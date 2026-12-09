import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  deriveTitle,
  extractSummary,
  firstLine,
  newId,
  nowIso,
  redactSecrets,
  TERMINAL_TASK_STATES,
  truncateEnd,
  type AgentMessage,
  type ArtifactRef,
  type FileRef,
  type MessageType,
  type Participant,
  type Project,
  type Session,
  type Task,
  type TaskKind,
} from '@alien/shared';
import { buildAgentInstructions, buildHandoffPrompt, buildInboxPrompt, buildUserTurnPrompt, type InboxEntry } from '../context/prompts.js';
import { agentSummaryId, digestId } from '../context/memory.js';
import type { EventBus } from '../events/bus.js';
import type { WorktreeService } from '../git/worktrees.js';
import type { Logger } from '../observability/logger.js';
import type { PermissionManager } from '../permissions/manager.js';
import type { Store } from '../persistence/store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { AgentRuntime, TurnOutcome } from '../sessions/runtime.js';
import { WorkspaceError, type WorkspaceResolver } from '../sessions/workspaces.js';

/** Raised for requests that violate collaboration rules; the message is shown to the calling agent. */
export class CollaborationError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'forbidden' | 'limit' | 'cycle' | 'invalid' | 'unavailable',
  ) {
    super(message);
    this.name = 'CollaborationError';
  }
}

export interface Caller {
  sessionId: string;
  participantId: string;
  workspaceKey: string;
}

export interface AgentRequestInput {
  kind: Exclude<TaskKind, 'user_turn' | 'workflow_step'>;
  to: string;
  title?: string;
  instructions: string;
  files?: FileRef[];
  acceptanceCriteria?: string;
  writeAccess?: boolean;
  wait: boolean;
  timeoutSec?: number;
  extraContext?: string;
}

export interface RequestResult {
  task: Task;
  /** Present when the call waited and the task reached a terminal state. */
  response?: AgentMessage;
  waitedSec?: number;
  timedOutWaiting?: boolean;
}

const MESSAGE_TYPE_FOR_KIND: Record<AgentRequestInput['kind'], MessageType> = {
  delegation: 'delegation',
  consultation: 'consultation',
  question: 'question',
  review: 'review_request',
};

interface Waiter {
  resolve: (task: Task) => void;
}

export interface CollaborationDeps {
  store: Store;
  bus: EventBus;
  runtime: AgentRuntime;
  providers: ProviderRegistry;
  workspaces: WorkspaceResolver;
  log: Logger;
  mcpServerName: string;
  onSessionChanged: (sessionId: string) => void;
  worktrees?: WorktreeService;
  permissions?: PermissionManager;
}

/**
 * The communication engine: typed messages, the task graph, synchronous and asynchronous delivery, inboxes, loop
 * prevention and cancellation. Both the user and agents (through MCP tools) go through this service.
 */
export class CollaborationService {
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly inbox = new Map<string, InboxEntry[]>();
  /** Wait-for graph: participant key → participant keys it is synchronously waiting on (with counts). */
  private readonly waitGraph = new Map<string, Map<string, number>>();
  private readonly explicitResults = new Map<string, { summary: string; details?: string }>();
  private readonly paused = new Set<string>();
  private readonly timedOut = new Set<string>();
  private readonly pumping = new Set<string>();
  private stopping = false;

  constructor(private readonly deps: CollaborationDeps) {}

  /** Refuse new dispatches and inbox deliveries (engine shutdown). In-flight work is drained by the caller. */
  shutdown(): void {
    this.stopping = true;
    this.inbox.clear();
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private session(sessionId: string): Session {
    const s = this.deps.store.getSession(sessionId);
    if (!s) throw new CollaborationError(`Session ${sessionId} not found`, 'not_found');
    return s;
  }

  private project(session: Session): Project {
    const p = this.deps.store.getProject(session.projectId);
    if (!p) throw new CollaborationError('Project not found', 'not_found');
    return p;
  }

  private participant(sessionId: string, id: string): Participant {
    const p = this.deps.store.getParticipant(sessionId, id);
    if (!p) {
      const known = this.deps.store.listParticipants(sessionId).map((x) => x.id);
      throw new CollaborationError(`No participant “${id}” in this session. Known participants: ${known.join(', ')}`, 'not_found');
    }
    return p;
  }

  private collaborationEnabled(session: Session): boolean {
    return session.mode !== 'single' && this.deps.store.listParticipants(session.id).length > 1;
  }

  instructionsFor(session: Session, participant: Participant): string {
    const participants = this.deps.store.listParticipants(session.id);
    const providerNames = Object.fromEntries(this.deps.providers.list().map((p) => [p.id, p.displayName]));
    return buildAgentInstructions({
      session,
      project: this.project(session),
      participant,
      participants,
      providerNames,
      collaborationEnabled: this.collaborationEnabled(session),
      mcpServerName: this.deps.mcpServerName,
    });
  }

  private emitTimelineMessage(message: AgentMessage): void {
    const item = this.deps.store.appendTimeline({
      sessionId: message.sessionId,
      kind: 'message',
      actor: message.from,
      taskId: message.taskId,
      messageId: message.id,
      data: { kind: 'message', message },
    });
    this.deps.bus.emit({ type: 'timeline.upsert', item });
  }

  private saveTask(task: Task, opts: { timeline?: boolean } = {}): Task {
    this.deps.store.upsertTask(task);
    this.deps.bus.emit({ type: 'task.updated', task });
    if (task.kind !== 'user_turn') {
      const existing = this.deps.store.findTimelineByTask(task.id, 'task');
      if (existing) {
        const item = this.deps.store.updateTimelineData(existing.id, { kind: 'task', task });
        if (item) this.deps.bus.emit({ type: 'timeline.upsert', item });
      } else if (opts.timeline !== false) {
        const item = this.deps.store.appendTimeline({ sessionId: task.sessionId, kind: 'task', actor: task.requester, taskId: task.id, data: { kind: 'task', task } });
        this.deps.bus.emit({ type: 'timeline.upsert', item });
      }
    }
    return task;
  }

  private newMessage(m: Omit<AgentMessage, 'id' | 'createdAt' | 'files' | 'artifacts' | 'status'> & Partial<Pick<AgentMessage, 'files' | 'artifacts' | 'status'>>): AgentMessage {
    const message: AgentMessage = {
      id: newId('msg'),
      createdAt: nowIso(),
      files: [],
      artifacts: [],
      status: 'delivered',
      ...m,
      content: redactSecrets(m.content),
      summary: m.summary ? redactSecrets(m.summary) : undefined,
    };
    this.deps.store.insertMessage(message);
    return message;
  }

  private key(sessionId: string, participantId: string): string {
    return `${sessionId}:${participantId}`;
  }

  // ───────────────────────────── wait-for graph ─────────────────────────────

  private reaches(from: string, to: string, seen = new Set<string>()): boolean {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    for (const next of this.waitGraph.get(from)?.keys() ?? []) if (this.reaches(next, to, seen)) return true;
    return false;
  }

  private addWait(from: string, to: string): void {
    const edges = this.waitGraph.get(from) ?? new Map<string, number>();
    edges.set(to, (edges.get(to) ?? 0) + 1);
    this.waitGraph.set(from, edges);
  }

  private removeWait(from: string, to: string): void {
    const edges = this.waitGraph.get(from);
    if (!edges) return;
    const n = (edges.get(to) ?? 1) - 1;
    if (n <= 0) edges.delete(to);
    else edges.set(to, n);
    if (!edges.size) this.waitGraph.delete(from);
  }

  // ───────────────────────────── user turns ─────────────────────────────

  /** `existing`: a user message already recorded (e.g. by the workflow runner) that this turn answers. */
  async sendUserMessage(sessionId: string, content: string, target?: string, files: FileRef[] = [], existing?: AgentMessage, images: ArtifactRef[] = []): Promise<{ message: AgentMessage; task: Task }> {
    const session = this.session(sessionId);
    const assignee = this.participant(sessionId, target ?? session.primaryParticipantId);
    const message = existing ?? this.newMessage({ sessionId, from: 'user', to: assignee.id, type: 'user', content, files, artifacts: images });
    const task: Task = {
      id: newId('task'),
      sessionId,
      rootTaskId: '',
      kind: 'user_turn',
      requester: 'user',
      assignee: assignee.id,
      title: deriveTitle(content, 100) || 'User request',
      instructions: content,
      status: 'queued',
      depth: 0,
      writeAccess: assignee.permissions.fileWrite !== 'none',
      turns: 0,
      createdAt: nowIso(),
      requestMessageId: message.id,
    };
    task.rootTaskId = task.id;
    message.taskId = task.id;
    this.deps.store.db.run('UPDATE messages SET task_id = ? WHERE id = ?', task.id, message.id);
    if (!existing) this.emitTimelineMessage(message);
    this.saveTask(task);
    this.dispatch(task, buildUserTurnPrompt(content, files));
    return { message, task };
  }

  // ───────────────────────────── agent requests ─────────────────────────────

  async createAgentRequest(caller: Caller, input: AgentRequestInput): Promise<RequestResult> {
    const session = this.session(caller.sessionId);
    const settings = session.settings;
    if (!this.collaborationEnabled(session)) throw new CollaborationError('Collaboration tools are disabled in single-agent mode.', 'forbidden');
    if (this.paused.has(session.id)) throw new CollaborationError('The session is paused by the user. Try again later.', 'forbidden');
    const requester = this.participant(session.id, caller.participantId);
    if (!requester.permissions.canDelegate) {
      throw new CollaborationError(`${requester.displayName} is not allowed to delegate or consult in this session (role: ${requester.role}).`, 'forbidden');
    }
    if (input.to === requester.id) throw new CollaborationError('You cannot send a request to yourself.', 'invalid');
    const assignee = this.participant(session.id, input.to);
    const providerInfo = this.deps.providers.info(assignee.providerId);
    if (!providerInfo || !providerInfo.config.enabled) throw new CollaborationError(`${assignee.displayName} is unavailable (provider disabled).`, 'unavailable');
    if (providerInfo.install.state === 'not_installed') throw new CollaborationError(`${assignee.displayName} is not installed on this machine.`, 'unavailable');
    if (providerInfo.auth.state === 'unauthenticated') throw new CollaborationError(`${assignee.displayName} is not signed in. Ask the user to sign in on the Agents page.`, 'unavailable');

    const { task: callerTask } = this.deps.runtime.callerContext(session.id, requester.id, caller.workspaceKey);
    const depth = (callerTask?.depth ?? 0) + 1;
    if (depth > settings.maxDelegationDepth) {
      throw new CollaborationError(`Delegation depth limit reached (${settings.maxDelegationDepth}). Do the work yourself or report back to your requester.`, 'limit');
    }
    const tasks = this.deps.store.listTasks(session.id);
    const agentTasks = tasks.filter((t) => t.kind !== 'user_turn');
    if (agentTasks.length >= settings.maxTasks) throw new CollaborationError(`Session task budget exhausted (${settings.maxTasks} tasks).`, 'limit');
    const usedMinutes = this.usedAgentMinutes(session.id);
    if (usedMinutes >= settings.sessionBudgetMinutes) {
      throw new CollaborationError(`Session time budget exhausted (${settings.sessionBudgetMinutes} agent-minutes used).`, 'limit');
    }

    // Coalesce duplicate open requests.
    const fingerprint = createHash('sha256').update(`${requester.id}|${assignee.id}|${input.kind}|${input.instructions.trim()}`).digest('hex');
    const duplicate = tasks.find((t) => !TERMINAL_TASK_STATES.includes(t.status) && t.requester === requester.id && t.assignee === assignee.id && t.kind === input.kind && createHash('sha256').update(`${t.requester}|${t.assignee}|${t.kind}|${t.instructions.trim()}`).digest('hex') === fingerprint);

    const fromKey = this.key(session.id, requester.id);
    const toKey = this.key(session.id, assignee.id);
    if (input.wait && this.reaches(toKey, fromKey)) {
      throw new CollaborationError(
        `${assignee.displayName} is currently waiting for your answer, so it cannot answer you synchronously (this would deadlock). ` +
          'Answer its request with your best judgement and stated assumptions, or use send_message (type "clarification"); it will be delivered when it is free.',
        'cycle',
      );
    }

    let task = duplicate;
    if (!task) {
      const writeAccess = input.kind === 'delegation' && input.writeAccess === true;
      const message = this.newMessage({
        sessionId: session.id,
        from: requester.id,
        to: assignee.id,
        type: MESSAGE_TYPE_FOR_KIND[input.kind],
        content: input.instructions,
        summary: input.title,
        files: input.files ?? [],
        parentTaskId: callerTask?.id,
      });
      task = {
        id: newId('task'),
        sessionId: session.id,
        parentTaskId: callerTask?.id,
        rootTaskId: callerTask?.rootTaskId ?? '',
        kind: input.kind,
        requester: requester.id,
        assignee: assignee.id,
        title: input.title?.trim() || deriveTitle(input.instructions, 100) || 'Request',
        instructions: input.instructions,
        acceptanceCriteria: input.acceptanceCriteria,
        status: 'queued',
        depth,
        writeAccess,
        turns: 0,
        createdAt: nowIso(),
        deadlineAt: new Date(Date.now() + settings.taskTimeoutSec * 1000).toISOString(),
        requestMessageId: message.id,
      };
      if (!task.rootTaskId) task.rootTaskId = task.id;
      message.taskId = task.id;
      this.deps.store.db.run('UPDATE messages SET task_id = ? WHERE id = ?', task.id, message.id);
      this.emitTimelineMessage(message);
      this.saveTask(task);
      const files = input.files ?? [];
      const created = task;
      this.dispatch(created, undefined, { files, extraContext: input.extraContext, requesterBlocked: input.wait });
    }
    if (!input.wait) return { task };
    return this.waitFor(caller, task, Math.min(input.timeoutSec ?? settings.syncWaitSec, settings.syncWaitSec), fromKey, toKey);
  }

  private usedAgentMinutes(sessionId: string): number {
    let ms = 0;
    for (const run of this.deps.store.listRuns(sessionId)) {
      const end = run.endedAt ? Date.parse(run.endedAt) : Date.now();
      ms += Math.max(0, end - Date.parse(run.startedAt));
    }
    return ms / 60_000;
  }

  private async waitFor(caller: Caller, task: Task, timeoutSec: number, fromKey: string, toKey: string): Promise<RequestResult> {
    const started = Date.now();
    const { run } = this.deps.runtime.callerContext(caller.sessionId, caller.participantId, caller.workspaceKey);
    this.addWait(fromKey, toKey);
    if (run) this.deps.runtime.suspendRun(run.id);
    try {
      const done = await this.awaitTerminal(task.id, timeoutSec * 1000);
      const waitedSec = Math.round((Date.now() - started) / 1000);
      if (!done) return { task: this.deps.store.getTask(task.id) ?? task, waitedSec, timedOutWaiting: true };
      const response = done.responseMessageId ? this.deps.store.getMessage(done.responseMessageId) : undefined;
      if (response) this.deps.store.updateMessageStatus(response.id, 'read');
      return { task: done, response, waitedSec };
    } finally {
      this.removeWait(fromKey, toKey);
      if (run) this.deps.runtime.resumeRun(run.id);
    }
  }

  /** Resolves with the task once terminal, or undefined after the timeout. */
  awaitTerminal(taskId: string, timeoutMs: number): Promise<Task | undefined> {
    const current = this.deps.store.getTask(taskId);
    if (current && TERMINAL_TASK_STATES.includes(current.status)) return Promise.resolve(current);
    return new Promise((resolve) => {
      const set = this.waiters.get(taskId) ?? new Set<Waiter>();
      const waiter: Waiter = {
        resolve: (t) => {
          clearTimeout(timer);
          resolve(t);
        },
      };
      const timer = setTimeout(() => {
        set.delete(waiter);
        resolve(undefined);
      }, Math.max(0, timeoutMs));
      set.add(waiter);
      this.waiters.set(taskId, set);
    });
  }

  // ───────────────────────────── dispatch & execution ─────────────────────────────

  /**
   * Run one workflow step as a tracked task (requested by the workflow, i.e. "system") and wait for it to finish.
   * Used by the collaboration-mode strategies and custom workflows.
   */
  async runStep(
    sessionId: string,
    input: {
      assignee: string;
      title: string;
      instructions: string;
      writeAccess: boolean;
      isolation: 'shared' | 'isolated';
      parentTaskId?: string;
      extraContext?: string;
      files?: FileRef[];
      acceptanceCriteria?: string;
      workflowRunId?: string;
      stepKey?: string;
    },
  ): Promise<Task> {
    const session = this.session(sessionId);
    const assignee = this.participant(sessionId, input.assignee);
    const message = this.newMessage({
      sessionId,
      from: 'system',
      to: assignee.id,
      type: 'delegation',
      content: input.instructions,
      summary: input.title,
      files: input.files ?? [],
      parentTaskId: input.parentTaskId,
    });
    const parent = input.parentTaskId ? this.deps.store.getTask(input.parentTaskId) : undefined;
    const task: Task = {
      id: newId('task'),
      sessionId,
      parentTaskId: input.parentTaskId,
      rootTaskId: parent?.rootTaskId ?? '',
      kind: 'workflow_step',
      requester: 'system',
      assignee: assignee.id,
      title: input.title,
      instructions: input.instructions,
      acceptanceCriteria: input.acceptanceCriteria,
      status: 'queued',
      depth: (parent?.depth ?? 0) + 1,
      writeAccess: input.writeAccess,
      turns: 0,
      createdAt: nowIso(),
      deadlineAt: new Date(Date.now() + session.settings.taskTimeoutSec * 1000).toISOString(),
      requestMessageId: message.id,
      workflowRunId: input.workflowRunId,
      stepKey: input.stepKey,
    };
    if (!task.rootTaskId) task.rootTaskId = task.id;
    this.deps.store.db.run('UPDATE messages SET task_id = ? WHERE id = ?', task.id, message.id);
    message.taskId = task.id;
    this.emitTimelineMessage(message);
    this.saveTask(task);
    this.dispatch(task, undefined, { files: input.files, extraContext: input.extraContext, isolation: input.isolation });
    const done = await this.awaitTerminal(task.id, session.settings.taskTimeoutSec * 1000 + 120_000);
    return done ?? this.deps.store.getTask(task.id) ?? task;
  }

  private dispatch(task: Task, prompt?: string, ctx: { files?: FileRef[]; extraContext?: string; requesterBlocked?: boolean; isolation?: 'shared' | 'isolated' } = {}): void {
    if (this.stopping) return;
    const promise = this.execute(task, prompt, ctx)
      .catch((err: Error) => {
        this.deps.log.error('task execution crashed', { taskId: task.id, err });
        const t = this.deps.store.getTask(task.id);
        if (t && !TERMINAL_TASK_STATES.includes(t.status)) this.finishTask({ ...t, status: 'failed', error: err.message, completedAt: nowIso() });
      })
      .finally(() => this.running.delete(task.id));
    this.running.set(task.id, promise);
  }

  private async execute(
    initial: Task,
    promptOverride: string | undefined,
    ctx: { files?: FileRef[]; extraContext?: string; requesterBlocked?: boolean; isolation?: 'shared' | 'isolated' },
  ): Promise<void> {
    const session = this.session(initial.sessionId);
    const project = this.project(session);
    const assignee = this.participant(session.id, initial.assignee);
    let task: Task = { ...initial, status: 'running', startedAt: nowIso(), turns: initial.turns + 1 };

    let workspace;
    try {
      workspace = await this.deps.workspaces.resolve(project, session, assignee, task, { requesterBlocked: ctx.requesterBlocked, isolation: ctx.isolation });
    } catch (err) {
      const message = err instanceof WorkspaceError ? err.message : `Could not prepare a workspace: ${(err as Error).message}`;
      this.finishTask({ ...task, status: 'failed', error: message, completedAt: nowIso() });
      return;
    }
    if (workspace.worktree) task.worktreeId = workspace.worktree.id;
    this.saveTask(task);
    this.deps.onSessionChanged(session.id);

    const requesterName = task.requester === 'user' ? 'the user' : task.requester === 'system' ? 'the Murmuration workflow (on behalf of the user)' : (this.deps.store.getParticipant(session.id, task.requester)?.displayName ?? task.requester);
    const memories = promptOverride ? [] : this.relevantMemories(project.id, `${task.title} ${task.instructions}`).filter((m) => m.id !== digestId(session.id) && m.id !== agentSummaryId(session.id));
    // The digest helps once there is finished work to summarize; it never includes this task itself.
    const digest = promptOverride ? undefined : this.sessionDigestFor(session.id, task.id);
    task.contextMemoryIds = [...memories.map((m) => m.id), ...(digest ? [digestId(session.id)] : []), ...(digest && this.deps.store.getMemory(agentSummaryId(session.id)) ? [agentSummaryId(session.id)] : [])];
    this.saveTask(task);
    const prompt =
      promptOverride ??
      buildHandoffPrompt({
        task,
        requesterName,
        project,
        cwd: workspace.cwd,
        files: ctx.files ?? [],
        memories,
        digest,
        recent: this.deps.store.listMessages(session.id, { participant: task.requester, limit: 6 }).filter((m) => m.taskId !== task.id),
        branch: workspace.branch,
        extraContext: ctx.extraContext,
        ancestry: this.ancestry(task),
      });

    const timer = setTimeout(() => {
      this.timedOut.add(task.id);
      void this.deps.runtime.interruptTask(task.id);
    }, session.settings.taskTimeoutSec * 1000);
    let outcome: TurnOutcome;
    try {
      outcome = await this.deps.runtime.runTurn({
        session,
        participant: assignee,
        prompt,
        cwd: workspace.cwd,
        task,
        recipient: task.requester === 'user' ? undefined : task.requester,
        access: workspace.access,
        writableRoots: workspace.writableRoots,
        readableRoots: workspace.readableRoots,
        instructions: this.instructionsFor(session, assignee),
        collaboration: this.collaborationEnabled(session),
        images: this.imagesFor(task),
      });
    } finally {
      clearTimeout(timer);
    }
    const latest = this.deps.store.getTask(task.id) ?? task;
    if (TERMINAL_TASK_STATES.includes(latest.status)) return; // cancelled meanwhile
    task = { ...latest };
    const res = outcome.result;
    const explicit = this.explicitResults.get(task.id);
    this.explicitResults.delete(task.id);
    if (res.status === 'completed' || (res.status === 'cancelled' && explicit)) {
      let full = explicit ? [explicit.summary, explicit.details].filter(Boolean).join('\n\n') : res.text;
      const { summary, body } = extractSummary(full || '(no text output)');
      let changeNote = '';
      if (workspace.worktree && this.deps.worktrees) {
        try {
          const commit = await this.deps.worktrees.commitTaskResult(workspace.worktree, task, assignee);
          const files = commit.files;
          changeNote = files.length
            ? `\n\n[Murmuration] ${files.length} file(s) changed on branch ${workspace.worktree.branch}${commit.sha ? ` (commit ${commit.sha.slice(0, 10)})` : ''}: ` +
              files
                .slice(0, 20)
                .map((f) => `${f.path} (+${f.additions}/-${f.deletions})`)
                .join(', ') +
              `. Review with get_task_diff("${task.id}") and merge with merge_task_changes("${task.id}").`
            : `\n\n[Murmuration] No file changes were made on branch ${workspace.worktree.branch}.`;
          if (files.length) {
            const item = this.deps.store.appendTimeline({
              sessionId: session.id,
              kind: 'diff',
              actor: assignee.id,
              taskId: task.id,
              data: { kind: 'diff', title: `${assignee.displayName} · ${workspace.worktree.branch}`, files },
            });
            this.deps.bus.emit({ type: 'timeline.upsert', item });
          }
        } catch (err) {
          changeNote = `\n\n[Murmuration] Could not commit the worktree changes: ${(err as Error).message}`;
        }
      }
      full = `${full || body}${changeNote}`;
      this.finishTask({
        ...task,
        status: 'completed',
        resultFull: redactSecrets(full),
        resultSummary: redactSecrets(`${explicit?.summary ?? summary ?? truncateEnd(body.replace(/\s+/g, ' '), 400)}${changeNote ? ' ' + changeNote.trim().split('. Review')[0] : ''}`),
        completedAt: nowIso(),
      });
    } else if (res.status === 'cancelled') {
      const timedOut = this.timedOut.delete(task.id);
      const reason = timedOut ? `Timed out after ${session.settings.taskTimeoutSec} s` : this.stopping ? 'Stopped because Murmuration closed' : 'Cancelled';
      this.finishTask({ ...task, status: timedOut ? 'timed_out' : 'cancelled', error: reason, completedAt: nowIso() });
    } else {
      this.finishTask({ ...task, status: 'failed', error: res.error ?? 'The agent turn failed', resultFull: res.text || undefined, completedAt: nowIso() });
    }
  }

  /** Parent chain (root first) so the receiving agent knows why the work exists. */
  private ancestry(task: Task): { id: string; title: string; requester: string }[] {
    const chain: { id: string; title: string; requester: string }[] = [];
    let current = task.parentTaskId ? this.deps.store.getTask(task.parentTaskId) : undefined;
    while (current && chain.length < 6) {
      chain.unshift({ id: current.id, title: current.title, requester: current.requester });
      current = current.parentTaskId ? this.deps.store.getTask(current.parentTaskId) : undefined;
    }
    return chain;
  }

  /** Images the user attached to the message that started a user turn (other tasks carry text only). */
  private imagesFor(task: Task): { path: string; mimeType: string }[] | undefined {
    if (task.kind !== 'user_turn' || !task.requestMessageId) return undefined;
    const message = this.deps.store.getMessage(task.requestMessageId);
    const images = (message?.artifacts ?? []).filter((a) => a.kind === 'image' && a.uri && a.mimeType && existsSync(a.uri));
    return images.length ? images.map((a) => ({ path: a.uri!, mimeType: a.mimeType! })) : undefined;
  }

  private sessionDigestFor(sessionId: string, taskId: string): string | undefined {
    const finished = this.deps.store.listTasks(sessionId).filter((t) => t.id !== taskId && t.kind !== 'user_turn' && TERMINAL_TASK_STATES.includes(t.status));
    if (!finished.length) return undefined;
    const digest = this.deps.store.getMemory(digestId(sessionId));
    const summary = this.deps.store.getMemory(agentSummaryId(sessionId));
    if (!summary) return digest?.content;
    // The agent-written summary (asked for by the user) comes first; the automatic digest adds what happened since.
    return [`${summary.title} (${summary.updatedAt.slice(0, 16).replace('T', ' ')} UTC):`, summary.content, digest ? `Latest automatic digest:\n${digest.content}` : '']
      .filter(Boolean)
      .join('\n\n');
  }

  private relevantMemories(projectId: string, text: string) {
    try {
      return this.deps.store.searchMemories(projectId, text, 8);
    } catch {
      return [];
    }
  }

  private finishTask(task: Task): void {
    const session = this.deps.store.getSession(task.sessionId);
    let response: AgentMessage | undefined;
    if (session) {
      const content =
        task.status === 'completed'
          ? (task.resultFull ?? '')
          : `Task ${task.status.replace('_', ' ')}${task.error ? `: ${task.error}` : ''}${task.resultFull ? `\n\nPartial output:\n${task.resultFull}` : ''}`;
      const type: MessageType = task.status !== 'completed' ? (task.status === 'cancelled' ? 'cancellation' : 'error') : task.kind === 'review' ? 'review_feedback' : task.kind === 'delegation' ? 'completion' : 'response';
      response = this.newMessage({
        sessionId: task.sessionId,
        taskId: task.id,
        parentTaskId: task.parentTaskId,
        inReplyTo: task.requestMessageId,
        from: task.assignee,
        to: task.requester,
        type,
        content: content || '(empty response)',
        summary: task.resultSummary,
      });
      task = { ...task, responseMessageId: response.id };
      if (task.requestMessageId) this.deps.store.updateMessageStatus(task.requestMessageId, task.status === 'completed' ? 'answered' : 'failed');
      // The assignee's streamed output is already in the timeline; the response card summarizes it for agent tasks.
      if (task.requester !== 'user' || task.status !== 'completed') this.emitTimelineMessage(response);
    }
    this.saveTask(task);
    const waiters = this.waiters.get(task.id);
    this.waiters.delete(task.id);
    const hadWaiters = Boolean(waiters?.size);
    for (const w of waiters ?? []) w.resolve(task);
    // Results go to the requester's inbox; cancellations do not wake the requester up (whoever cancelled already knows).
    if (session && response && task.requester !== 'user' && task.requester !== 'system' && !hadWaiters && task.status !== 'cancelled') {
      this.enqueueInbox(session.id, task.requester, { message: response, task });
    }
    if (session) {
      this.pumpInbox(session.id, task.assignee);
      this.deps.onSessionChanged(session.id);
    }
  }

  // ───────────────────────────── inbox ─────────────────────────────

  private enqueueInbox(sessionId: string, participantId: string, entry: InboxEntry): void {
    const key = this.key(sessionId, participantId);
    const list = this.inbox.get(key) ?? [];
    list.push(entry);
    this.inbox.set(key, list);
    this.pumpInbox(sessionId, participantId);
  }

  inboxSize(sessionId: string, participantId: string): number {
    return this.inbox.get(this.key(sessionId, participantId))?.length ?? 0;
  }

  /** Deliver queued results to an idle agent as a follow-up turn of the task that spawned them. */
  private pumpInbox(sessionId: string, participantId: string): void {
    const key = this.key(sessionId, participantId);
    const entries = this.inbox.get(key);
    if (this.stopping || !entries?.length || this.pumping.has(key) || this.paused.has(sessionId)) return;
    const session = this.deps.store.getSession(sessionId);
    if (!session?.settings.autoDeliverInbox) return;
    if (this.deps.runtime.isBusy(sessionId, participantId)) return;
    // Wait for any of this participant's tasks still finishing their bookkeeping.
    const parentId = entries.map((e) => e.task?.parentTaskId).find(Boolean);
    const parent = parentId ? this.deps.store.getTask(parentId) : undefined;
    if (parent && parent.turns >= session.settings.maxTurnsPerTask) {
      const item = this.deps.store.appendTimeline({
        sessionId,
        kind: 'status',
        actor: 'system',
        data: { kind: 'status', level: 'warning', text: `Turn budget for task “${parent.title}” reached; ${entries.length} update(s) for ${participantId} were not auto-delivered.` },
      });
      this.deps.bus.emit({ type: 'timeline.upsert', item });
      this.inbox.delete(key);
      return;
    }
    this.inbox.delete(key);
    this.pumping.add(key);
    void this.runFollowUp(session, participantId, entries, parent).finally(() => {
      this.pumping.delete(key);
      this.pumpInbox(sessionId, participantId);
    });
  }

  private async runFollowUp(session: Session, participantId: string, entries: InboxEntry[], parent: Task | undefined): Promise<void> {
    const participant = this.deps.store.getParticipant(session.id, participantId);
    if (!participant) return;
    const project = this.project(session);
    for (const e of entries) this.deps.store.updateMessageStatus(e.message.id, 'read');
    const workspace = await this.deps.workspaces.resolve(project, session, participant, parent && parent.kind !== 'user_turn' ? parent : undefined, { requesterBlocked: false }).catch(() => undefined);
    if (!workspace) return;
    const base = parent ?? undefined;
    if (base) this.saveTask({ ...base, turns: base.turns + 1 });
    const outcome = await this.deps.runtime.runTurn({
      session,
      participant,
      prompt: buildInboxPrompt(entries),
      cwd: workspace.cwd,
      task: base ? (this.deps.store.getTask(base.id) ?? base) : undefined,
      recipient: base && base.requester !== 'user' ? base.requester : undefined,
      access: workspace.access,
      writableRoots: workspace.writableRoots,
      readableRoots: workspace.readableRoots,
      instructions: this.instructionsFor(session, participant),
      collaboration: this.collaborationEnabled(session),
    });
    if (outcome.result.status !== 'completed' || !outcome.result.text) return;
    const recipient = base?.requester ?? 'user';
    const { summary } = extractSummary(outcome.result.text);
    const followUp = this.newMessage({
      sessionId: session.id,
      taskId: base?.id,
      from: participantId,
      to: recipient,
      type: recipient === 'user' ? 'response' : 'progress',
      content: outcome.result.text,
      summary,
    });
    if (recipient !== 'user') {
      this.emitTimelineMessage(followUp);
      const requesterBusyWaiting = base && !TERMINAL_TASK_STATES.includes(base.status);
      if (!requesterBusyWaiting) this.enqueueInbox(session.id, recipient, { message: followUp, task: base });
    }
  }

  // ───────────────────────────── messages ─────────────────────────────

  sendMessage(caller: Caller, input: { to: string; type: MessageType; content: string; taskId?: string; inReplyTo?: string }): AgentMessage {
    const session = this.session(caller.sessionId);
    const from = this.participant(session.id, caller.participantId);
    const targets =
      input.to === 'broadcast'
        ? this.deps.store.listParticipants(session.id).filter((p) => p.id !== from.id).map((p) => p.id)
        : input.to === 'user'
          ? ['user']
          : [this.participant(session.id, input.to).id];
    let last: AgentMessage | undefined;
    for (const to of targets) {
      const message = this.newMessage({ sessionId: session.id, from: from.id, to, type: input.type, content: input.content, taskId: input.taskId, inReplyTo: input.inReplyTo });
      this.emitTimelineMessage(message);
      if (to !== 'user' && ['clarification', 'disagreement', 'question', 'review_feedback', 'response'].includes(input.type)) {
        this.enqueueInbox(session.id, to, { message, task: input.taskId ? this.deps.store.getTask(input.taskId) : undefined });
      }
      last = message;
    }
    return last!;
  }

  reportProgress(caller: Caller, taskId: string | undefined, content: string): AgentMessage {
    const { task: current } = this.deps.runtime.callerContext(caller.sessionId, caller.participantId, caller.workspaceKey);
    const task = taskId ? this.deps.store.getTask(taskId) : current;
    const to = task?.requester ?? 'user';
    const message = this.newMessage({ sessionId: caller.sessionId, from: caller.participantId, to, type: 'progress', content, taskId: task?.id });
    this.emitTimelineMessage(message);
    return message;
  }

  completeTask(caller: Caller, taskId: string, summary: string, details?: string): Task {
    const task = this.deps.store.getTask(taskId);
    if (!task || task.sessionId !== caller.sessionId) throw new CollaborationError(`Task ${taskId} not found`, 'not_found');
    if (task.assignee !== caller.participantId) throw new CollaborationError('Only the assignee can complete a task.', 'forbidden');
    if (TERMINAL_TASK_STATES.includes(task.status)) return task;
    this.explicitResults.set(taskId, { summary, details });
    return task;
  }

  // ───────────────────────────── queries ─────────────────────────────

  getTask(caller: Caller, taskId: string): Task {
    const task = this.deps.store.getTask(taskId);
    if (!task || task.sessionId !== caller.sessionId) throw new CollaborationError(`Task ${taskId} not found in this session`, 'not_found');
    return task;
  }

  async waitForTasks(caller: Caller, taskIds: string[], timeoutSec: number): Promise<Task[]> {
    const session = this.session(caller.sessionId);
    const tasks = taskIds.map((id) => this.getTask(caller, id));
    const fromKey = this.key(session.id, caller.participantId);
    const targets = tasks.filter((t) => !TERMINAL_TASK_STATES.includes(t.status)).map((t) => this.key(session.id, t.assignee));
    for (const to of targets) {
      if (this.reaches(to, fromKey)) throw new CollaborationError('Waiting here would deadlock: one of these agents is waiting on you.', 'cycle');
    }
    const { run } = this.deps.runtime.callerContext(caller.sessionId, caller.participantId, caller.workspaceKey);
    for (const to of targets) this.addWait(fromKey, to);
    if (run) this.deps.runtime.suspendRun(run.id);
    try {
      const limit = Math.min(timeoutSec, session.settings.syncWaitSec) * 1000;
      const deadline = Date.now() + limit;
      await Promise.all(tasks.map((t) => this.awaitTerminal(t.id, Math.max(0, deadline - Date.now()))));
      return tasks.map((t) => this.deps.store.getTask(t.id) ?? t);
    } finally {
      for (const to of targets) this.removeWait(fromKey, to);
      if (run) this.deps.runtime.resumeRun(run.id);
    }
  }

  // ───────────────────────────── worktree results ─────────────────────────────

  private taskWorktree(caller: Caller, taskId: string) {
    const task = this.getTask(caller, taskId);
    if (!task.worktreeId || !this.deps.worktrees) throw new CollaborationError(`Task ${taskId} has no isolated worktree (it was not a write task).`, 'invalid');
    const worktree = this.deps.store.getWorktree(task.worktreeId);
    if (!worktree) throw new CollaborationError('Worktree record not found', 'not_found');
    return { task, worktree };
  }

  async taskDiff(caller: Caller, taskId: string): Promise<string> {
    const { worktree } = this.taskWorktree(caller, taskId);
    return this.deps.worktrees!.taskDiff(worktree.id);
  }

  /** Merge a task's branch into the project branch. Always requires the user's approval. */
  async requestMerge(caller: Caller, taskId: string): Promise<{ merged: boolean; message: string; conflicts: string[] }> {
    const { task, worktree } = this.taskWorktree(caller, taskId);
    if (worktree.status === 'merged') return { merged: true, message: `Already merged (${worktree.branch}).`, conflicts: [] };
    if (!TERMINAL_TASK_STATES.includes(task.status)) throw new CollaborationError('The task is still running; wait for it to finish before merging.', 'invalid');
    const session = this.session(caller.sessionId);
    const project = this.project(session);
    const requester = this.participant(session.id, caller.participantId);
    if (!this.deps.permissions) throw new CollaborationError('Merging is not available.', 'unavailable');
    const stat = await this.deps.worktrees!.diffStat(project.path, `${worktree.baseRef}...${worktree.branch}`).catch(() => []);
    const decision = await this.deps.permissions.decide(
      { session, participant: requester, cwd: project.path, writableRoots: [project.path], readableRoots: [project.path] },
      {
        kind: 'merge',
        toolName: 'merge_task_changes',
        title: `Merge ${worktree.branch} (${task.assignee}: ${truncateEnd(task.title, 60)}) into the project branch`,
        details: stat.length ? stat.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join('\n') : 'No file changes detected.',
        paths: stat.map((f) => f.path),
        sessionScopeAvailable: false,
      },
    );
    if (decision.behavior !== 'allow') return { merged: false, message: 'The user did not approve the merge.', conflicts: [] };
    const outcome = await this.deps.worktrees!.merge(worktree.id);
    const item = this.deps.store.appendTimeline({
      sessionId: session.id,
      kind: 'status',
      actor: 'system',
      taskId: task.id,
      data: { kind: 'status', level: outcome.merged ? 'info' : 'warning', text: outcome.message + (outcome.conflicts.length ? ` Conflicts: ${outcome.conflicts.join(', ')}` : '') },
    });
    this.deps.bus.emit({ type: 'timeline.upsert', item });
    return outcome;
  }

  // ───────────────────────────── cancellation & control ─────────────────────────────

  async cancelTask(taskId: string, reason: string, actor: string): Promise<Task> {
    const task = this.deps.store.getTask(taskId);
    if (!task) throw new CollaborationError(`Task ${taskId} not found`, 'not_found');
    if (actor !== 'user' && task.requester !== actor) throw new CollaborationError('Only the requester or the user can cancel a task.', 'forbidden');
    await this.cancelTree(task, reason);
    return this.deps.store.getTask(taskId) ?? task;
  }

  private async cancelTree(task: Task, reason: string): Promise<void> {
    for (const child of this.deps.store.listChildTasks(task.id)) await this.cancelTree(child, `Parent task cancelled: ${reason}`);
    if (TERMINAL_TASK_STATES.includes(task.status)) return;
    this.finishTask({ ...task, status: 'cancelled', error: reason, completedAt: nowIso() });
    await this.deps.runtime.interruptTask(task.id);
    this.deps.store.audit('system', 'task.cancelled', task.id, { reason });
  }

  async stopSession(sessionId: string, reason = 'Stopped by the user'): Promise<void> {
    for (const key of [...this.inbox.keys()]) if (key.startsWith(`${sessionId}:`)) this.inbox.delete(key);
    const open = this.deps.store.listTasks(sessionId).filter((t) => !TERMINAL_TASK_STATES.includes(t.status));
    for (const t of open.filter((t) => !t.parentTaskId)) await this.cancelTree(t, reason);
    for (const t of open) {
      const latest = this.deps.store.getTask(t.id);
      if (latest && !TERMINAL_TASK_STATES.includes(latest.status)) await this.cancelTree(latest, reason);
    }
    await this.deps.runtime.interruptSession(sessionId);
  }

  pause(sessionId: string): void {
    this.paused.add(sessionId);
  }

  resume(sessionId: string): void {
    this.paused.delete(sessionId);
    for (const p of this.deps.store.listParticipants(sessionId)) this.pumpInbox(sessionId, p.id);
  }

  isPaused(sessionId: string): boolean {
    return this.paused.has(sessionId);
  }

  runningTaskCount(sessionId?: string): number {
    if (!sessionId) return this.running.size;
    let n = 0;
    for (const id of this.running.keys()) if (this.deps.store.getTask(id)?.sessionId === sessionId) n++;
    return n;
  }

  /** Wait until all in-flight task executions have settled (tests, shutdown). */
  async drain(timeoutMs = 60_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.running.size > 0 && Date.now() < deadline) {
      await Promise.race([Promise.allSettled([...this.running.values()]), new Promise((r) => setTimeout(r, 100))]);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}
