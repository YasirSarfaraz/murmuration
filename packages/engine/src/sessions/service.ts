import {
  DEFAULT_PERMISSIONS,
  deriveTitle,
  firstLine,
  newId,
  nowIso,
  TERMINAL_TASK_STATES,
  type CollaborationMode,
  type ArtifactRef,
  type FileRef,
  type Participant,
  type ParticipantRole,
  type PermissionProfile,
  type Session,
  type SessionDetail,
  type SessionSettings,
} from '@alien/shared';
import type { CollaborationService } from '../comms/collaboration.js';
import type { EventBus } from '../events/bus.js';
import type { Git } from '../git/git.js';
import type { Logger } from '../observability/logger.js';
import type { PermissionManager } from '../permissions/manager.js';
import type { Store } from '../persistence/store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { SettingsService } from '../settings.js';
import { WORKFLOW_MODES, type WorkflowRunner } from '../workflows/runner.js';
import type { AgentRuntime } from './runtime.js';

export interface ParticipantInput {
  providerId: string;
  id?: string;
  role: ParticipantRole;
  model?: string;
  permissions?: PermissionProfile;
}

export interface CreateSessionInput {
  projectId: string;
  title?: string;
  mode: CollaborationMode;
  participants: ParticipantInput[];
  primaryParticipantId?: string;
  settings?: Partial<SessionSettings>;
  workflowId?: string;
}

export interface SessionServiceDeps {
  store: Store;
  bus: EventBus;
  providers: ProviderRegistry;
  collab: CollaborationService;
  runtime: AgentRuntime;
  permissions: PermissionManager;
  git: Git;
  settings: SettingsService;
  log: Logger;
  /** Runs the multi-step collaboration modes (review, parallel, debate, consensus, automatic, custom). */
  workflows?: WorkflowRunner;
}

export class SessionService {
  private readonly statusTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly deps: SessionServiceDeps) {}

  list(projectId?: string): Session[] {
    return this.deps.store.listSessions(projectId);
  }

  get(sessionId: string): Session {
    const s = this.deps.store.getSession(sessionId);
    if (!s) throw new Error('Session not found');
    return s;
  }

  detail(sessionId: string): SessionDetail {
    const session = this.get(sessionId);
    return {
      session,
      participants: this.deps.store.listParticipants(sessionId),
      tasks: this.deps.store.listTasks(sessionId),
      approvals: this.deps.store.listApprovals(sessionId),
    };
  }

  private defaultPermissions(role: ParticipantRole): PermissionProfile {
    const s = this.deps.settings.get();
    const fromSettings = role === 'judge' ? s.defaultPermissions.reviewer : s.defaultPermissions[role as keyof typeof s.defaultPermissions];
    return structuredClone(fromSettings ?? DEFAULT_PERMISSIONS[role]);
  }

  private buildParticipant(sessionId: string, input: ParticipantInput, taken: Set<string>): Participant {
    const info = this.deps.providers.info(input.providerId);
    if (!info) throw new Error(`Unknown provider ${input.providerId}`);
    let id = input.id ?? input.providerId;
    let n = 2;
    while (taken.has(id)) id = `${input.id ?? input.providerId}-${n++}`;
    taken.add(id);
    // A custom handle (e.g. "reviewer") or a second instance of a provider is shown in the name to keep agents distinguishable.
    const displayName = id === input.providerId ? info.displayName : `${info.displayName} · ${id}`;
    return {
      id,
      sessionId,
      providerId: input.providerId,
      displayName,
      role: input.role,
      model: input.model || info.config.model || undefined,
      permissions: input.permissions ?? this.defaultPermissions(input.role),
      status: 'idle',
      color: info.color,
    };
  }

  async create(input: CreateSessionInput): Promise<SessionDetail> {
    const project = this.deps.store.getProject(input.projectId);
    if (!project) throw new Error('Project not found');
    const settings = this.deps.settings.get();
    const id = newId('ses');
    const taken = new Set<string>();
    const participants = input.participants.map((p) => this.buildParticipant(id, p, taken));
    const primary =
      participants.find((p) => p.id === input.primaryParticipantId) ?? participants.find((p) => p.role === 'lead') ?? participants[0]!;
    if (primary.role !== 'lead') {
      primary.role = 'lead';
      if (!input.participants.find((p) => p.providerId === primary.providerId)?.permissions) primary.permissions = this.defaultPermissions('lead');
    }
    const baseBranch = project.isGitRepo ? await this.deps.git.currentBranch(project.path) : undefined;
    const session: Session = {
      id,
      projectId: project.id,
      title: input.title?.trim() || 'New session',
      mode: input.mode,
      primaryParticipantId: primary.id,
      status: 'idle',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      settings: { ...settings.defaultSessionSettings, ...(input.settings ?? {}) },
      workflowId: input.workflowId,
      baseBranch,
    };
    this.deps.store.db.transaction(() => {
      this.deps.store.upsertSession(session);
      participants.forEach((p, i) => this.deps.store.upsertParticipant(p, i));
    });
    this.deps.store.updateProject({ ...project, lastOpenedAt: nowIso() });
    this.deps.store.audit('user', 'session.create', id, { mode: input.mode, participants: participants.map((p) => `${p.id}:${p.role}`) });
    this.deps.bus.emit({ type: 'session.updated', session });
    for (const p of participants) this.deps.bus.emit({ type: 'participant.updated', participant: p });
    const item = this.deps.store.appendTimeline({
      sessionId: id,
      kind: 'status',
      actor: 'system',
      data: {
        kind: 'status',
        level: 'info',
        text: `Session started in ${input.mode.replace('_', ' ')} mode with ${participants.map((p) => `${p.displayName} (${p.role})`).join(', ')}. Primary: ${primary.displayName}.`,
      },
    });
    this.deps.bus.emit({ type: 'timeline.upsert', item });
    return this.detail(id);
  }

  update(input: { sessionId: string; title?: string; mode?: CollaborationMode; primaryParticipantId?: string; settings?: Partial<SessionSettings> }): SessionDetail {
    const session = this.get(input.sessionId);
    const next: Session = {
      ...session,
      title: input.title?.trim() || session.title,
      mode: input.mode ?? session.mode,
      settings: { ...session.settings, ...(input.settings ?? {}) },
      updatedAt: nowIso(),
    };
    if (input.primaryParticipantId && input.primaryParticipantId !== session.primaryParticipantId) {
      const p = this.deps.store.getParticipant(session.id, input.primaryParticipantId);
      if (!p) throw new Error('Participant not found');
      next.primaryParticipantId = p.id;
      if (p.role !== 'lead') {
        const promoted = { ...p, role: 'lead' as const, permissions: this.defaultPermissions('lead') };
        this.deps.store.upsertParticipant(promoted);
        this.deps.bus.emit({ type: 'participant.updated', participant: promoted });
      }
    }
    this.deps.store.upsertSession(next);
    this.deps.bus.emit({ type: 'session.updated', session: next });
    return this.detail(session.id);
  }

  async delete(sessionId: string): Promise<void> {
    await this.deps.collab.stopSession(sessionId, 'Session deleted');
    await this.deps.runtime.disposeSession(sessionId);
    this.deps.permissions.clearGrants(sessionId);
    this.deps.store.deleteSession(sessionId);
    this.deps.store.audit('user', 'session.delete', sessionId);
    this.deps.bus.emit({ type: 'session.removed', sessionId });
  }

  addParticipant(sessionId: string, input: ParticipantInput): SessionDetail {
    this.get(sessionId);
    const taken = new Set(this.deps.store.listParticipants(sessionId).map((p) => p.id));
    const p = this.buildParticipant(sessionId, input, taken);
    this.deps.store.upsertParticipant(p);
    this.deps.bus.emit({ type: 'participant.updated', participant: p });
    return this.detail(sessionId);
  }

  async updateParticipant(sessionId: string, participantId: string, patch: { role?: ParticipantRole; model?: string; permissions?: PermissionProfile }): Promise<SessionDetail> {
    const p = this.deps.store.getParticipant(sessionId, participantId);
    if (!p) throw new Error('Participant not found');
    const next: Participant = {
      ...p,
      role: patch.role ?? p.role,
      model: patch.model !== undefined ? patch.model || undefined : p.model,
      permissions: patch.permissions ?? (patch.role && patch.role !== p.role ? this.defaultPermissions(patch.role) : p.permissions),
    };
    this.deps.store.upsertParticipant(next);
    this.deps.store.audit('user', 'participant.update', `${sessionId}/${participantId}`, { role: next.role, model: next.model });
    this.deps.bus.emit({ type: 'participant.updated', participant: next });
    return this.detail(sessionId);
  }

  async removeParticipant(sessionId: string, participantId: string): Promise<SessionDetail> {
    const session = this.get(sessionId);
    if (session.primaryParticipantId === participantId) throw new Error('Choose another primary agent before removing this one');
    await this.deps.runtime.disposeParticipant(sessionId, participantId);
    this.deps.store.deleteParticipant(sessionId, participantId);
    this.deps.store.clearNativeSessions(sessionId, participantId);
    return this.detail(sessionId);
  }

  /**
   * A message in a workflow mode (review, parallel, debate, consensus, automatic, custom) starts a workflow run.
   * Messages addressed to one specific agent, and messages sent while a run is in progress, go straight to that
   * agent as a normal turn.
   */
  async send(sessionId: string, content: string, target?: string, files?: FileRef[], images: ArtifactRef[] = []): Promise<{ messageId: string; taskId?: string; workflowRunId?: string }> {
    const session = this.get(sessionId);
    if (this.deps.collab.isPaused(sessionId)) this.deps.collab.resume(sessionId);
    this.autoTitle(session, content);
    const runner = this.deps.workflows;
    const addressedToTeam = !target || target === session.primaryParticipantId;
    if (runner && WORKFLOW_MODES.includes(session.mode) && addressedToTeam && !runner.isActive(sessionId)) {
      const { runId, messageId } = runner.start(sessionId, content, { files: files ?? [], images });
      this.recomputeStatus(sessionId);
      return { messageId, workflowRunId: runId };
    }
    const { message, task } = await this.deps.collab.sendUserMessage(sessionId, content, target, files ?? [], undefined, images);
    this.recomputeStatus(sessionId);
    return { messageId: message.id, taskId: task.id };
  }

  /** Run a saved workflow (or the session's workflow mode) on a goal. */
  runWorkflow(sessionId: string, content: string, workflowId?: string): { workflowRunId: string } {
    const session = this.get(sessionId);
    const runner = this.deps.workflows;
    if (!runner) throw new Error('Workflows are not available in this engine');
    if (this.deps.collab.isPaused(sessionId)) this.deps.collab.resume(sessionId);
    this.autoTitle(session, content);
    const { runId } = runner.start(sessionId, content, { workflowId, mode: workflowId ? 'custom' : undefined });
    this.recomputeStatus(sessionId);
    return { workflowRunId: runId };
  }

  private autoTitle(session: Session, content: string): void {
    if (session.title !== 'New session') return;
    const titled = { ...session, title: deriveTitle(content, 60) || 'Session', status: session.status === 'interrupted' ? ('idle' as const) : session.status, updatedAt: nowIso() };
    this.deps.store.upsertSession(titled);
    this.deps.bus.emit({ type: 'session.updated', session: titled });
  }

  async stop(sessionId: string): Promise<void> {
    this.deps.workflows?.cancel(sessionId);
    this.deps.permissions.cancelSession(sessionId);
    await this.deps.collab.stopSession(sessionId);
    this.recomputeStatus(sessionId, true);
  }

  pause(sessionId: string): void {
    this.deps.collab.pause(sessionId);
    this.recomputeStatus(sessionId, true);
  }

  /** Resume a paused session, or continue work interrupted by an application restart. */
  async resume(sessionId: string): Promise<void> {
    const session = this.get(sessionId);
    this.deps.collab.resume(sessionId);
    const interruptedRun = this.deps.store
      .listWorkflowRuns(sessionId)
      .filter((r) => r.status === 'interrupted')
      .slice(-1)[0];
    if (interruptedRun && this.deps.workflows) {
      this.deps.store.upsertSession({ ...session, status: 'idle', updatedAt: nowIso() });
      this.deps.workflows.resume(interruptedRun.id);
      this.recomputeStatus(sessionId, true);
      return;
    }
    if (session.status === 'interrupted') {
      const interrupted = this.deps.store
        .listTasks(sessionId)
        .filter((t) => t.kind === 'user_turn' && t.status === 'cancelled' && t.error?.includes('restart'))
        .slice(-1)[0];
      const content = interrupted
        ? `The workstation restarted while you were working on: “${interrupted.title}”.\nYour previous conversation has been restored. Check the current state of the repository, then continue the task and report to the user.\n\nOriginal request:\n${interrupted.instructions}`
        : 'The workstation restarted. Review where the work stands and continue.';
      const next = { ...session, status: 'idle' as const, updatedAt: nowIso() };
      this.deps.store.upsertSession(next);
      await this.deps.collab.sendUserMessage(sessionId, content);
    }
    this.recomputeStatus(sessionId, true);
  }

  private disposed = false;

  /** Stop background status work (engine shutdown). */
  dispose(): void {
    this.disposed = true;
    for (const t of this.statusTimers.values()) clearTimeout(t);
    this.statusTimers.clear();
  }

  /** Derive and persist the session's display status from live facts. */
  recomputeStatus(sessionId: string, immediate = false): void {
    if (this.disposed) return;
    const run = () => {
      if (this.disposed) return;
      this.statusTimers.delete(sessionId);
      const session = this.deps.store.getSession(sessionId);
      if (!session) return;
      const pending = this.deps.permissions.pendingCount(sessionId) > 0;
      const active =
        this.deps.runtime.activeRunList(sessionId).length > 0 || this.deps.collab.runningTaskCount(sessionId) > 0 || this.deps.workflows?.isActive(sessionId) === true;
      let status: Session['status'];
      if (pending) status = 'waiting_approval';
      else if (active) status = 'running';
      else if (this.deps.collab.isPaused(sessionId)) status = 'paused';
      else if (session.status === 'interrupted') status = 'interrupted';
      else {
        const lastRun = this.deps.store.listRuns(sessionId).slice(-1)[0];
        status = lastRun?.status === 'failed' ? 'error' : 'idle';
      }
      if (status !== session.status) {
        const next = { ...session, status, updatedAt: nowIso() };
        this.deps.store.upsertSession(next);
        this.deps.bus.emit({ type: 'session.updated', session: next });
      }
    };
    if (immediate) return run();
    if (this.statusTimers.has(sessionId)) return;
    const timer = setTimeout(run, 30);
    timer.unref();
    this.statusTimers.set(sessionId, timer);
  }

  /** After a restart: mark work left in flight as interrupted so the user can resume it. */
  recoverAfterRestart(): { runs: number; tasks: number; sessions: number } {
    const store = this.deps.store;
    const runs = store.listRunsByStatus(['starting', 'running']);
    for (const r of runs) store.upsertRun({ ...r, status: 'interrupted', endedAt: r.endedAt ?? nowIso(), error: 'Interrupted by application restart' });
    const tasks = store.listTasksByStatus(['queued', 'running', 'input_required']);
    const sessions = new Set<string>();
    for (const t of tasks) {
      store.upsertTask({ ...t, status: 'cancelled', error: 'Interrupted by application restart', completedAt: nowIso() });
      sessions.add(t.sessionId);
    }
    const workflowSessions = new Set<string>();
    for (const run of store.listWorkflowRunsByStatus('running')) {
      store.upsertWorkflowRun({ ...run, status: 'interrupted', error: 'Interrupted by application restart', updatedAt: nowIso() });
      workflowSessions.add(run.sessionId);
      sessions.add(run.sessionId);
    }
    for (const sid of sessions) {
      const s = store.getSession(sid);
      if (!s) continue;
      store.upsertSession({ ...s, status: 'interrupted', updatedAt: nowIso() });
      store.appendTimeline({
        sessionId: sid,
        kind: 'status',
        actor: 'system',
        data: {
          kind: 'status',
          level: 'warning',
          text: workflowSessions.has(sid)
            ? 'The application restarted during a workflow run. Use “Resume” to continue it: finished steps are kept, the rest runs again.'
            : 'The application restarted while agents were working. Use “Resume” to continue with the restored agent sessions.',
        },
      });
    }
    for (const s of store.listSessions()) {
      if (s.status === 'running' || s.status === 'waiting_approval') {
        if (!sessions.has(s.id)) store.upsertSession({ ...s, status: 'idle', updatedAt: nowIso() });
      }
    }
    for (const s of store.listSessions()) {
      for (const p of store.listParticipants(s.id)) {
        if (p.status !== 'idle' && p.status !== 'offline') store.upsertParticipant({ ...p, status: 'idle', statusDetail: undefined });
      }
    }
    return { runs: runs.length, tasks: tasks.length, sessions: sessions.size };
  }

  openTaskCount(sessionId: string): number {
    return this.deps.store.listTasks(sessionId).filter((t) => !TERMINAL_TASK_STATES.includes(t.status)).length;
  }
}
