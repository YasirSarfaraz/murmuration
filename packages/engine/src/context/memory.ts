import { nowIso, TERMINAL_TASK_STATES, truncateEnd, type MemoryEntry, type Session, type Task } from '@alien/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../observability/logger.js';
import type { Store } from '../persistence/store.js';

/**
 * Shared memory services: the rolling session digest and compact memory indexes.
 *
 * The digest is a deterministic summary built from what the engine already records (task summaries, test results,
 * branches, decisions). It costs no model calls. It is refreshed after each finished task, test run or merge, and
 * included in hand-offs so a helper agent knows what already happened without the whole conversation.
 */

const DIGEST_MAX = 2400;

export const digestId = (sessionId: string) => `digest:${sessionId}`;
/** A summary written by one of the session's agents when the user asked for it (Memory panel). */
export const agentSummaryId = (sessionId: string) => `summary:${sessionId}`;

/** Compact index row for progressive disclosure (search first, fetch full entries by id only when needed). */
export function memoryIndexRow(m: MemoryEntry): Record<string, unknown> {
  return {
    id: m.id,
    kind: m.kind,
    scope: m.scope,
    title: m.title,
    snippet: truncateEnd(m.content.replace(/\s+/g, ' '), 160),
    pinned: Boolean(m.pinned) || undefined,
    updated: m.updatedAt.slice(0, 16).replace('T', ' '),
  };
}

export function buildSessionDigest(store: Store, session: Session): string | undefined {
  const tasks = store.listTasks(session.id);
  const participants = store.listParticipants(session.id);
  const name = (id: string) => (id === 'user' ? 'user' : id === 'system' ? 'workflow' : (participants.find((p) => p.id === id)?.id ?? id));
  const goals = tasks.filter((t) => t.kind === 'user_turn').map((t) => t.title);
  for (const run of store.listWorkflowRuns(session.id)) goals.push(`${truncateEnd(run.goal.split('\n')[0] ?? '', 100)} (${run.mode} run: ${run.status})`);
  const agentTasks = tasks.filter((t) => t.kind !== 'user_turn');
  const done = agentTasks.filter((t) => t.status === 'completed');
  const failed = agentTasks.filter((t) => ['failed', 'timed_out', 'cancelled'].includes(t.status));
  const open = agentTasks.filter((t) => !TERMINAL_TASK_STATES.includes(t.status));
  const tests = store
    .listTimeline(session.id)
    .filter((i) => i.data.kind === 'test')
    .slice(-4)
    .map((i) => (i.data.kind === 'test' ? `${i.data.command} → ${i.data.passed ? 'PASSED' : `FAILED (exit ${i.data.exitCode ?? '?'})`} at ${i.createdAt.slice(11, 16)}` : ''));
  const branches = store.listWorktrees(session.projectId).filter((w) => w.sessionId === session.id);
  const decisions = store
    .listMemories(session.projectId, session.id)
    .filter((m) => m.kind === 'decision' && m.id !== digestId(session.id))
    .slice(0, 5);
  if (!goals.length && !agentTasks.length && !tests.length) return undefined;

  const line = (t: Task) => `- ${name(t.assignee)} · ${t.kind.replace('_', ' ')}: ${truncateEnd(t.title, 70)}${t.resultSummary ? ` → ${truncateEnd(t.resultSummary.replace(/\s+/g, ' '), 220)}` : ''}`;
  const out: string[] = [`Session “${session.title}” (${session.mode.replace('_', ' ')}), updated ${nowIso().slice(0, 16).replace('T', ' ')} UTC.`];
  if (goals.length) out.push('', 'Requests:', ...goals.slice(-4).map((g) => `- ${truncateEnd(g, 140)}`));
  if (done.length) out.push('', `Finished work (${done.length}):`, ...done.slice(-8).map(line));
  if (failed.length) out.push('', 'Did not finish:', ...failed.slice(-4).map((t) => `- ${name(t.assignee)}: ${truncateEnd(t.title, 70)} (${t.status}${t.error ? `: ${truncateEnd(t.error, 100)}` : ''})`));
  if (tests.length) out.push('', 'Tests:', ...tests.map((t) => `- ${t}`));
  if (branches.length) out.push('', 'Agent branches:', ...branches.slice(-6).map((w) => `- ${w.branch}: ${w.status}${w.participantId ? ` (${name(w.participantId)})` : ''}`));
  if (decisions.length) out.push('', 'Decisions:', ...decisions.map((m) => `- ${truncateEnd(m.title, 120)}`));
  if (open.length) out.push('', 'In progress:', ...open.slice(-6).map((t) => `- ${name(t.assignee)}: ${truncateEnd(t.title, 80)} (${t.status})`));
  const text = out.join('\n');
  return text.length > DIGEST_MAX ? `${text.slice(0, DIGEST_MAX - 1)}…` : text;
}

export class MemoryService {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private disposed = false;

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly log: Logger,
  ) {
    bus.subscribe((e) => {
      if (e.type === 'task.updated' && e.task.kind !== 'user_turn' && TERMINAL_TASK_STATES.includes(e.task.status)) this.schedule(e.task.sessionId);
      else if (e.type === 'timeline.upsert' && e.item.data.kind === 'test') this.schedule(e.item.sessionId);
      else if (e.type === 'worktree.updated' && e.worktree.sessionId && e.worktree.status !== 'active') this.schedule(e.worktree.sessionId);
    });
  }

  /** Rebuild the digest shortly after activity settles. */
  schedule(sessionId: string, delayMs = 1200): void {
    if (this.disposed || this.timers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      try {
        this.refresh(sessionId);
      } catch (err) {
        this.log.warn('digest refresh failed', { sessionId, err });
      }
    }, delayMs);
    timer.unref();
    this.timers.set(sessionId, timer);
  }

  /** Rebuild and store the session digest now. */
  refresh(sessionId: string): MemoryEntry | undefined {
    if (this.disposed) return undefined;
    const session = this.store.getSession(sessionId);
    if (!session) return undefined;
    const content = buildSessionDigest(this.store, session);
    if (!content) return undefined;
    const now = nowIso();
    const entry = this.store.upsertMemory({
      id: digestId(sessionId),
      projectId: session.projectId,
      scope: 'session',
      scopeId: sessionId,
      kind: 'summary',
      title: `Session digest: ${truncateEnd(session.title, 80)}`,
      content,
      tags: ['digest'],
      source: 'system',
      createdAt: now,
      updatedAt: now,
    });
    return entry;
  }

  digest(sessionId: string): MemoryEntry | undefined {
    return this.store.getMemory(digestId(sessionId));
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
