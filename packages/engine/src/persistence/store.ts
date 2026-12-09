import {
  newId,
  nowIso,
  type AgentMessage,
  type AgentRun,
  type ApprovalRequest,
  type AuditEntry,
  type CheckpointInfo,
  type MemoryEntry,
  type Participant,
  type Project,
  type RegisteredTool,
  type Session,
  type Task,
  type TimelineData,
  type TimelineItem,
  type WorkflowDefinition,
  type WorkflowRun,
  type UsageSummary,
  type RunUsage,
  type WorktreeInfo,
} from '@alien/shared';
import type { Db } from './db.js';

const j = (v: unknown): string => JSON.stringify(v ?? null);
function p<T>(v: unknown, fallback: T): T {
  if (typeof v !== 'string') return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}
const opt = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));

type Row = Record<string, unknown>;

/**
 * Repository layer over SQLite. All methods are synchronous (node:sqlite) and small; callers own transactions for
 * multi-step updates via `db.transaction`.
 */
export class Store {
  private readonly nextSeq = new Map<string, number>();

  constructor(readonly db: Db) {}

  // ───────────── settings ─────────────
  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.get<Row>('SELECT value FROM settings WHERE key = ?', key);
    return row ? p<T>(row.value, fallback) : fallback;
  }
  setSetting(key: string, value: unknown): void {
    this.db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, j(value));
  }

  // ───────────── provider configs ─────────────
  getProviderConfig(providerId: string): { config: Record<string, unknown>; customManifest?: Record<string, unknown> } | undefined {
    const row = this.db.get<Row>('SELECT config, custom_manifest FROM provider_configs WHERE provider_id = ?', providerId);
    if (!row) return undefined;
    return { config: p(row.config, {}), customManifest: row.custom_manifest ? p(row.custom_manifest, undefined) : undefined };
  }
  listProviderConfigs(): { providerId: string; config: Record<string, unknown>; customManifest?: Record<string, unknown> }[] {
    return this.db.all<Row>('SELECT provider_id, config, custom_manifest FROM provider_configs').map((r) => ({
      providerId: String(r.provider_id),
      config: p(r.config, {}),
      customManifest: r.custom_manifest ? p(r.custom_manifest, undefined) : undefined,
    }));
  }
  saveProviderConfig(providerId: string, config: Record<string, unknown>, customManifest?: Record<string, unknown> | null): void {
    const existing = this.getProviderConfig(providerId);
    const manifest = customManifest === undefined ? existing?.customManifest : customManifest ?? undefined;
    this.db.run(
      `INSERT INTO provider_configs (provider_id, config, custom_manifest) VALUES (?, ?, ?)
       ON CONFLICT(provider_id) DO UPDATE SET config = excluded.config, custom_manifest = excluded.custom_manifest`,
      providerId,
      j(config),
      manifest ? j(manifest) : null,
    );
  }
  deleteProviderConfig(providerId: string): void {
    this.db.run('DELETE FROM provider_configs WHERE provider_id = ?', providerId);
  }

  // ───────────── projects ─────────────
  private project(r: Row): Project {
    return {
      id: String(r.id),
      name: String(r.name),
      path: String(r.path),
      isGitRepo: Boolean(r.is_git),
      settings: p(r.settings, {}),
      createdAt: String(r.created_at),
      lastOpenedAt: opt(r.last_opened_at),
    };
  }
  listProjects(): Project[] {
    return this.db.all<Row>('SELECT * FROM projects ORDER BY COALESCE(last_opened_at, created_at) DESC').map((r) => this.project(r));
  }
  getProject(id: string): Project | undefined {
    const r = this.db.get<Row>('SELECT * FROM projects WHERE id = ?', id);
    return r ? this.project(r) : undefined;
  }
  getProjectByPath(path: string): Project | undefined {
    const r = this.db.get<Row>('SELECT * FROM projects WHERE path = ? COLLATE NOCASE', path);
    return r ? this.project(r) : undefined;
  }
  insertProject(project: Project): Project {
    this.db.run(
      'INSERT INTO projects (id, name, path, is_git, settings, created_at, last_opened_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      project.id,
      project.name,
      project.path,
      project.isGitRepo ? 1 : 0,
      j(project.settings),
      project.createdAt,
      project.lastOpenedAt ?? null,
    );
    return project;
  }
  updateProject(project: Project): Project {
    this.db.run(
      'UPDATE projects SET name = ?, is_git = ?, settings = ?, last_opened_at = ? WHERE id = ?',
      project.name,
      project.isGitRepo ? 1 : 0,
      j(project.settings),
      project.lastOpenedAt ?? null,
      project.id,
    );
    return project;
  }
  deleteProject(id: string): void {
    this.db.run('DELETE FROM projects WHERE id = ?', id);
  }

  // ───────────── sessions ─────────────
  private session(r: Row): Session {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      title: String(r.title),
      mode: r.mode as Session['mode'],
      primaryParticipantId: String(r.primary_participant_id),
      status: r.status as Session['status'],
      settings: p(r.settings, {} as Session['settings']),
      summary: opt(r.summary),
      workflowId: opt(r.workflow_id),
      baseBranch: opt(r.base_branch),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
  listSessions(projectId?: string): Session[] {
    const rows = projectId
      ? this.db.all<Row>('SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC', projectId)
      : this.db.all<Row>('SELECT * FROM sessions ORDER BY updated_at DESC');
    return rows.map((r) => this.session(r));
  }
  getSession(id: string): Session | undefined {
    const r = this.db.get<Row>('SELECT * FROM sessions WHERE id = ?', id);
    return r ? this.session(r) : undefined;
  }
  upsertSession(s: Session): Session {
    this.db.run(
      `INSERT INTO sessions (id, project_id, title, mode, primary_participant_id, status, settings, summary, workflow_id, base_branch, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, mode = excluded.mode, primary_participant_id = excluded.primary_participant_id,
         status = excluded.status, settings = excluded.settings, summary = excluded.summary, workflow_id = excluded.workflow_id,
         base_branch = excluded.base_branch, updated_at = excluded.updated_at`,
      s.id,
      s.projectId,
      s.title,
      s.mode,
      s.primaryParticipantId,
      s.status,
      j(s.settings),
      s.summary ?? null,
      s.workflowId ?? null,
      s.baseBranch ?? null,
      s.createdAt,
      s.updatedAt,
    );
    return s;
  }
  deleteSession(id: string): void {
    this.db.run('DELETE FROM sessions WHERE id = ?', id);
    this.nextSeq.delete(id);
  }

  // ───────────── participants ─────────────
  private participant(r: Row): Participant {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      providerId: String(r.provider_id),
      displayName: String(r.display_name),
      role: r.role as Participant['role'],
      model: opt(r.model),
      permissions: p(r.permissions, {} as Participant['permissions']),
      status: r.status as Participant['status'],
      statusDetail: opt(r.status_detail),
      color: String(r.color),
    };
  }
  listParticipants(sessionId: string): Participant[] {
    return this.db.all<Row>('SELECT * FROM participants WHERE session_id = ? ORDER BY position', sessionId).map((r) => this.participant(r));
  }
  getParticipant(sessionId: string, id: string): Participant | undefined {
    const r = this.db.get<Row>('SELECT * FROM participants WHERE session_id = ? AND id = ?', sessionId, id);
    return r ? this.participant(r) : undefined;
  }
  upsertParticipant(pt: Participant, position?: number): Participant {
    const pos =
      position ??
      (this.db.get<Row>('SELECT position FROM participants WHERE session_id = ? AND id = ?', pt.sessionId, pt.id)?.position as number | undefined) ??
      ((this.db.get<Row>('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM participants WHERE session_id = ?', pt.sessionId)?.n as number) ?? 0);
    this.db.run(
      `INSERT INTO participants (session_id, id, provider_id, display_name, role, model, permissions, status, status_detail, color, position)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, id) DO UPDATE SET provider_id = excluded.provider_id, display_name = excluded.display_name, role = excluded.role,
         model = excluded.model, permissions = excluded.permissions, status = excluded.status, status_detail = excluded.status_detail,
         color = excluded.color, position = excluded.position`,
      pt.sessionId,
      pt.id,
      pt.providerId,
      pt.displayName,
      pt.role,
      pt.model ?? null,
      j(pt.permissions),
      pt.status,
      pt.statusDetail ?? null,
      pt.color,
      pos,
    );
    return pt;
  }
  deleteParticipant(sessionId: string, id: string): void {
    this.db.run('DELETE FROM participants WHERE session_id = ? AND id = ?', sessionId, id);
  }

  // ───────────── native sessions ─────────────
  getNativeSession(sessionId: string, participantId: string, workspace: string): string | undefined {
    const r = this.db.get<Row>(
      'SELECT native_id FROM native_sessions WHERE session_id = ? AND participant_id = ? AND workspace = ? COLLATE NOCASE',
      sessionId,
      participantId,
      workspace,
    );
    return r ? String(r.native_id) : undefined;
  }
  saveNativeSession(sessionId: string, participantId: string, providerId: string, workspace: string, nativeId: string): void {
    const now = nowIso();
    this.db.run(
      `INSERT INTO native_sessions (id, session_id, participant_id, provider_id, workspace, native_id, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, participant_id, workspace) DO UPDATE SET native_id = excluded.native_id, provider_id = excluded.provider_id, last_used_at = excluded.last_used_at`,
      newId('ns'),
      sessionId,
      participantId,
      providerId,
      workspace,
      nativeId,
      now,
      now,
    );
  }
  clearNativeSessions(sessionId: string, participantId?: string): void {
    if (participantId) this.db.run('DELETE FROM native_sessions WHERE session_id = ? AND participant_id = ?', sessionId, participantId);
    else this.db.run('DELETE FROM native_sessions WHERE session_id = ?', sessionId);
  }

  // ───────────── messages ─────────────
  private message(r: Row): AgentMessage {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      taskId: opt(r.task_id),
      parentTaskId: opt(r.parent_task_id),
      inReplyTo: opt(r.in_reply_to),
      from: String(r.sender),
      to: String(r.recipient),
      type: r.type as AgentMessage['type'],
      content: String(r.content),
      summary: opt(r.summary),
      files: p(r.files, []),
      artifacts: p(r.artifacts, []),
      status: r.status as AgentMessage['status'],
      createdAt: String(r.created_at),
    };
  }
  insertMessage(m: AgentMessage): AgentMessage {
    this.db.run(
      `INSERT INTO messages (id, session_id, task_id, parent_task_id, in_reply_to, sender, recipient, type, content, summary, files, artifacts, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      m.id,
      m.sessionId,
      m.taskId ?? null,
      m.parentTaskId ?? null,
      m.inReplyTo ?? null,
      m.from,
      m.to,
      m.type,
      m.content,
      m.summary ?? null,
      j(m.files),
      j(m.artifacts),
      m.status,
      m.createdAt,
    );
    return m;
  }
  updateMessageStatus(id: string, status: AgentMessage['status']): void {
    this.db.run('UPDATE messages SET status = ? WHERE id = ?', status, id);
  }
  getMessage(id: string): AgentMessage | undefined {
    const r = this.db.get<Row>('SELECT * FROM messages WHERE id = ?', id);
    return r ? this.message(r) : undefined;
  }
  listMessages(sessionId: string, filter: { taskId?: string; participant?: string; limit?: number; types?: string[] } = {}): AgentMessage[] {
    const clauses = ['session_id = ?'];
    const params: (string | number)[] = [sessionId];
    if (filter.taskId) {
      clauses.push('(task_id = ? OR parent_task_id = ?)');
      params.push(filter.taskId, filter.taskId);
    }
    if (filter.participant) {
      clauses.push('(sender = ? OR recipient = ?)');
      params.push(filter.participant, filter.participant);
    }
    if (filter.types?.length) {
      clauses.push(`type IN (${filter.types.map(() => '?').join(',')})`);
      params.push(...filter.types);
    }
    const limit = Math.min(filter.limit ?? 1000, 5000);
    const rows = this.db.all<Row>(
      `SELECT * FROM (SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ${limit}) ORDER BY created_at ASC`,
      ...params,
    );
    return rows.map((r) => this.message(r));
  }

  // ───────────── tasks ─────────────
  private task(r: Row): Task {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      parentTaskId: opt(r.parent_task_id),
      rootTaskId: String(r.root_task_id),
      kind: r.kind as Task['kind'],
      requester: String(r.requester),
      assignee: String(r.assignee),
      title: String(r.title),
      instructions: String(r.instructions),
      acceptanceCriteria: opt(r.acceptance_criteria),
      status: r.status as Task['status'],
      depth: Number(r.depth),
      writeAccess: Boolean(r.write_access),
      worktreeId: opt(r.worktree_id),
      resultSummary: opt(r.result_summary),
      resultFull: opt(r.result_full),
      error: opt(r.error),
      turns: Number(r.turns ?? 0),
      requestMessageId: opt(r.request_message_id),
      responseMessageId: opt(r.response_message_id),
      createdAt: String(r.created_at),
      startedAt: opt(r.started_at),
      completedAt: opt(r.completed_at),
      deadlineAt: opt(r.deadline_at),
      contextMemoryIds: r.context_memory_ids ? p(r.context_memory_ids, []) : undefined,
      workflowRunId: opt(r.workflow_run_id),
      stepKey: opt(r.step_key),
    };
  }
  upsertTask(t: Task): Task {
    this.db.run(
      `INSERT INTO tasks (id, session_id, parent_task_id, root_task_id, kind, requester, assignee, title, instructions, acceptance_criteria, status, depth,
         write_access, worktree_id, result_summary, result_full, error, turns, request_message_id, response_message_id, created_at, started_at, completed_at, deadline_at,
         context_memory_ids, workflow_run_id, step_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, worktree_id = excluded.worktree_id, result_summary = excluded.result_summary,
         result_full = excluded.result_full, error = excluded.error, turns = excluded.turns, response_message_id = excluded.response_message_id,
         started_at = excluded.started_at, completed_at = excluded.completed_at, deadline_at = excluded.deadline_at, title = excluded.title,
         instructions = excluded.instructions, assignee = excluded.assignee, write_access = excluded.write_access, request_message_id = excluded.request_message_id,
         context_memory_ids = excluded.context_memory_ids, workflow_run_id = excluded.workflow_run_id, step_key = excluded.step_key`,
      t.id,
      t.sessionId,
      t.parentTaskId ?? null,
      t.rootTaskId,
      t.kind,
      t.requester,
      t.assignee,
      t.title,
      t.instructions,
      t.acceptanceCriteria ?? null,
      t.status,
      t.depth,
      t.writeAccess ? 1 : 0,
      t.worktreeId ?? null,
      t.resultSummary ?? null,
      t.resultFull ?? null,
      t.error ?? null,
      t.turns,
      t.requestMessageId ?? null,
      t.responseMessageId ?? null,
      t.createdAt,
      t.startedAt ?? null,
      t.completedAt ?? null,
      t.deadlineAt ?? null,
      t.contextMemoryIds ? j(t.contextMemoryIds) : null,
      t.workflowRunId ?? null,
      t.stepKey ?? null,
    );
    return t;
  }
  getTask(id: string): Task | undefined {
    const r = this.db.get<Row>('SELECT * FROM tasks WHERE id = ?', id);
    return r ? this.task(r) : undefined;
  }
  listTasks(sessionId: string): Task[] {
    return this.db.all<Row>('SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at ASC', sessionId).map((r) => this.task(r));
  }
  listChildTasks(parentTaskId: string): Task[] {
    return this.db.all<Row>('SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY created_at ASC', parentTaskId).map((r) => this.task(r));
  }
  listTasksByStatus(statuses: Task['status'][]): Task[] {
    return this.db
      .all<Row>(`SELECT * FROM tasks WHERE status IN (${statuses.map(() => '?').join(',')})`, ...statuses)
      .map((r) => this.task(r));
  }

  // ───────────── runs ─────────────
  private run(r: Row): AgentRun {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      participantId: String(r.participant_id),
      providerId: String(r.provider_id),
      taskId: opt(r.task_id),
      nativeSessionId: opt(r.native_session_id),
      cwd: String(r.cwd),
      status: r.status as AgentRun['status'],
      startedAt: String(r.started_at),
      endedAt: opt(r.ended_at),
      error: opt(r.error),
      usage: r.usage ? p(r.usage, undefined) : undefined,
      finalText: opt(r.final_text),
    };
  }
  upsertRun(run: AgentRun): AgentRun {
    this.db.run(
      `INSERT INTO runs (id, session_id, participant_id, provider_id, task_id, native_session_id, cwd, status, started_at, ended_at, error, usage, final_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET native_session_id = excluded.native_session_id, status = excluded.status, ended_at = excluded.ended_at,
         error = excluded.error, usage = excluded.usage, final_text = excluded.final_text`,
      run.id,
      run.sessionId,
      run.participantId,
      run.providerId,
      run.taskId ?? null,
      run.nativeSessionId ?? null,
      run.cwd,
      run.status,
      run.startedAt,
      run.endedAt ?? null,
      run.error ?? null,
      run.usage ? j(run.usage) : null,
      run.finalText ?? null,
    );
    return run;
  }
  listRuns(sessionId: string): AgentRun[] {
    return this.db.all<Row>('SELECT * FROM runs WHERE session_id = ? ORDER BY started_at ASC', sessionId).map((r) => this.run(r));
  }
  listRunsByStatus(statuses: AgentRun['status'][]): AgentRun[] {
    return this.db.all<Row>(`SELECT * FROM runs WHERE status IN (${statuses.map(() => '?').join(',')})`, ...statuses).map((r) => this.run(r));
  }

  // ───────────── timeline ─────────────
  private timelineItem(r: Row): TimelineItem {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      seq: Number(r.seq),
      kind: r.kind as TimelineItem['kind'],
      actor: String(r.actor),
      runId: opt(r.run_id),
      taskId: opt(r.task_id),
      messageId: opt(r.message_id),
      approvalId: opt(r.approval_id),
      data: p<TimelineData>(r.data, { kind: 'status', level: 'warning', text: 'unreadable item' }),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
  private allocateSeq(sessionId: string): number {
    let next = this.nextSeq.get(sessionId);
    if (next === undefined) {
      const row = this.db.get<Row>('SELECT COALESCE(MAX(seq), 0) AS m FROM timeline WHERE session_id = ?', sessionId);
      next = Number(row?.m ?? 0) + 1;
    }
    this.nextSeq.set(sessionId, next + 1);
    return next;
  }
  appendTimeline(item: Omit<TimelineItem, 'seq' | 'createdAt' | 'updatedAt' | 'id'> & { id?: string }): TimelineItem {
    const now = nowIso();
    const full: TimelineItem = { ...item, id: item.id ?? newId('tl'), seq: this.allocateSeq(item.sessionId), createdAt: now, updatedAt: now };
    this.db.run(
      `INSERT INTO timeline (id, session_id, seq, kind, actor, run_id, task_id, message_id, approval_id, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      full.id,
      full.sessionId,
      full.seq,
      full.kind,
      full.actor,
      full.runId ?? null,
      full.taskId ?? null,
      full.messageId ?? null,
      full.approvalId ?? null,
      j(full.data),
      full.createdAt,
      full.updatedAt,
    );
    return full;
  }
  updateTimelineData(id: string, data: TimelineData): TimelineItem | undefined {
    this.db.run('UPDATE timeline SET data = ?, updated_at = ? WHERE id = ?', j(data), nowIso(), id);
    const r = this.db.get<Row>('SELECT * FROM timeline WHERE id = ?', id);
    return r ? this.timelineItem(r) : undefined;
  }
  getTimelineItem(id: string): TimelineItem | undefined {
    const r = this.db.get<Row>('SELECT * FROM timeline WHERE id = ?', id);
    return r ? this.timelineItem(r) : undefined;
  }
  listTimeline(sessionId: string, afterSeq = 0, limit = 2000): TimelineItem[] {
    return this.db
      .all<Row>('SELECT * FROM timeline WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?', sessionId, afterSeq, limit)
      .map((r) => this.timelineItem(r));
  }
  findTimelineByApproval(approvalId: string): TimelineItem | undefined {
    const r = this.db.get<Row>('SELECT * FROM timeline WHERE approval_id = ?', approvalId);
    return r ? this.timelineItem(r) : undefined;
  }
  findTimelineByTask(taskId: string, kind: TimelineItem['kind']): TimelineItem | undefined {
    const r = this.db.get<Row>('SELECT * FROM timeline WHERE task_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1', taskId, kind);
    return r ? this.timelineItem(r) : undefined;
  }

  // ───────────── approvals ─────────────
  private approval(r: Row): ApprovalRequest {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      participantId: String(r.participant_id),
      runId: opt(r.run_id),
      kind: r.kind as ApprovalRequest['kind'],
      title: String(r.title),
      details: String(r.details),
      command: opt(r.command),
      paths: p(r.paths, []),
      risk: r.risk as ApprovalRequest['risk'],
      status: r.status as ApprovalRequest['status'],
      decision: opt(r.decision) as ApprovalRequest['decision'],
      options: p(r.options, ['allow_once', 'deny']),
      reason: opt(r.reason),
      createdAt: String(r.created_at),
      decidedAt: opt(r.decided_at),
    };
  }
  upsertApproval(a: ApprovalRequest): ApprovalRequest {
    this.db.run(
      `INSERT INTO approvals (id, session_id, participant_id, run_id, kind, title, details, command, paths, risk, status, decision, options, reason, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, decision = excluded.decision, reason = excluded.reason, decided_at = excluded.decided_at`,
      a.id,
      a.sessionId,
      a.participantId,
      a.runId ?? null,
      a.kind,
      a.title,
      a.details,
      a.command ?? null,
      j(a.paths),
      a.risk,
      a.status,
      a.decision ?? null,
      j(a.options),
      a.reason ?? null,
      a.createdAt,
      a.decidedAt ?? null,
    );
    return a;
  }
  getApproval(id: string): ApprovalRequest | undefined {
    const r = this.db.get<Row>('SELECT * FROM approvals WHERE id = ?', id);
    return r ? this.approval(r) : undefined;
  }
  listApprovals(sessionId?: string, status?: ApprovalRequest['status']): ApprovalRequest[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (sessionId) {
      clauses.push('session_id = ?');
      params.push(sessionId);
    }
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.all<Row>(`SELECT * FROM approvals ${where} ORDER BY created_at ASC`, ...params).map((r) => this.approval(r));
  }

  // ───────────── memory ─────────────
  private memory(r: Row): MemoryEntry {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      scope: r.scope as MemoryEntry['scope'],
      scopeId: String(r.scope_id),
      kind: r.kind as MemoryEntry['kind'],
      title: String(r.title),
      content: String(r.content),
      tags: p(r.tags, []),
      source: String(r.source),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      pinned: Boolean(r.pinned),
    };
  }
  /** Insert or replace (used for the rolling session digest, which keeps a stable id). */
  upsertMemory(m: MemoryEntry): MemoryEntry {
    const existing = this.getMemory(m.id);
    if (!existing) return this.insertMemory(m);
    this.db.run(
      'UPDATE memories SET title = ?, content = ?, tags = ?, kind = ?, source = ?, updated_at = ? WHERE id = ?',
      m.title,
      m.content,
      j(m.tags),
      m.kind,
      m.source,
      m.updatedAt,
      m.id,
    );
    return { ...m, pinned: existing.pinned, createdAt: existing.createdAt };
  }
  getMemory(id: string): MemoryEntry | undefined {
    const r = this.db.get<Row>('SELECT * FROM memories WHERE id = ?', id);
    return r ? this.memory(r) : undefined;
  }
  getMemories(ids: string[]): MemoryEntry[] {
    return ids.map((id) => this.getMemory(id)).filter((m): m is MemoryEntry => Boolean(m));
  }
  setMemoryPinned(id: string, pinned: boolean): MemoryEntry | undefined {
    this.db.run('UPDATE memories SET pinned = ? WHERE id = ?', pinned ? 1 : 0, id);
    return this.getMemory(id);
  }
  /** Tasks whose hand-off included this memory (newest first). */
  tasksUsingMemory(memoryId: string, limit = 20): Task[] {
    return this.db
      // instr(): exact substring match on the JSON array (LIKE would treat "_" in ids as a wildcard).
      .all<Row>(`SELECT * FROM tasks WHERE instr(context_memory_ids, ?) > 0 ORDER BY created_at DESC LIMIT ?`, JSON.stringify(memoryId), limit)
      .map((r) => this.task(r));
  }
  insertMemory(m: MemoryEntry): MemoryEntry {
    this.db.run(
      `INSERT INTO memories (id, project_id, scope, scope_id, kind, title, content, tags, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      m.id,
      m.projectId,
      m.scope,
      m.scopeId,
      m.kind,
      m.title,
      m.content,
      j(m.tags),
      m.source,
      m.createdAt,
      m.updatedAt,
    );
    return m;
  }
  listMemories(projectId: string, sessionId?: string): MemoryEntry[] {
    const rows = sessionId
      ? this.db.all<Row>(
          `SELECT * FROM memories WHERE project_id = ? AND (scope = 'project' OR (scope = 'session' AND scope_id = ?) OR scope = 'task') ORDER BY pinned DESC, updated_at DESC`,
          projectId,
          sessionId,
        )
      : this.db.all<Row>('SELECT * FROM memories WHERE project_id = ? ORDER BY pinned DESC, updated_at DESC', projectId);
    return rows.map((r) => this.memory(r));
  }
  searchMemories(projectId: string, query: string, limit = 20): MemoryEntry[] {
    const terms = query
      .replace(/["'*^:(){}[\]]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 1)
      .slice(0, 12)
      .map((t) => `"${t}"*`);
    if (!terms.length) return [];
    const match = terms.join(' OR ');
    const rows = this.db.all<Row>(
      `SELECT m.* FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
       WHERE memories_fts MATCH ? AND m.project_id = ? ORDER BY m.pinned DESC, bm25(memories_fts) LIMIT ?`,
      match,
      projectId,
      limit,
    );
    return rows.map((r) => this.memory(r));
  }
  deleteMemory(id: string): void {
    this.db.run('DELETE FROM memories WHERE id = ?', id);
  }

  // ───────────── worktrees ─────────────
  private worktree(r: Row): WorktreeInfo {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      sessionId: opt(r.session_id),
      taskId: opt(r.task_id),
      participantId: opt(r.participant_id),
      path: String(r.path),
      branch: String(r.branch),
      baseRef: String(r.base_ref),
      status: r.status as WorktreeInfo['status'],
      createdAt: String(r.created_at),
    };
  }
  upsertWorktree(w: WorktreeInfo): WorktreeInfo {
    this.db.run(
      `INSERT INTO worktrees (id, project_id, session_id, task_id, participant_id, path, branch, base_ref, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status`,
      w.id,
      w.projectId,
      w.sessionId ?? null,
      w.taskId ?? null,
      w.participantId ?? null,
      w.path,
      w.branch,
      w.baseRef,
      w.status,
      w.createdAt,
    );
    return w;
  }
  getWorktree(id: string): WorktreeInfo | undefined {
    const r = this.db.get<Row>('SELECT * FROM worktrees WHERE id = ?', id);
    return r ? this.worktree(r) : undefined;
  }
  listWorktrees(projectId: string): WorktreeInfo[] {
    return this.db.all<Row>('SELECT * FROM worktrees WHERE project_id = ? ORDER BY created_at DESC', projectId).map((r) => this.worktree(r));
  }

  // ───────────── checkpoints ─────────────
  insertCheckpoint(c: CheckpointInfo): CheckpointInfo {
    this.db.run(
      'INSERT INTO checkpoints (id, project_id, session_id, ref, sha, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      c.id,
      c.projectId,
      c.sessionId ?? null,
      c.ref,
      c.sha,
      c.description,
      c.createdAt,
    );
    return c;
  }
  listCheckpoints(projectId: string): CheckpointInfo[] {
    return this.db.all<Row>('SELECT * FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC', projectId).map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      sessionId: opt(r.session_id),
      ref: String(r.ref),
      sha: String(r.sha),
      description: String(r.description),
      createdAt: String(r.created_at),
    }));
  }
  getCheckpoint(id: string): CheckpointInfo | undefined {
    return this.db
      .all<Row>('SELECT * FROM checkpoints WHERE id = ?', id)
      .map((r) => ({
        id: String(r.id),
        projectId: String(r.project_id),
        sessionId: opt(r.session_id),
        ref: String(r.ref),
        sha: String(r.sha),
        description: String(r.description),
        createdAt: String(r.created_at),
      }))[0];
  }

  // ───────────── workflows ─────────────
  // ───────────── workflow runs ─────────────
  private workflowRun(r: Row): WorkflowRun {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      mode: r.mode as WorkflowRun['mode'],
      workflowId: opt(r.workflow_id),
      goal: String(r.goal),
      messageId: opt(r.message_id),
      status: r.status as WorkflowRun['status'],
      error: opt(r.error),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      endedAt: opt(r.ended_at),
    };
  }
  upsertWorkflowRun(w: WorkflowRun): WorkflowRun {
    this.db.run(
      `INSERT INTO workflow_runs (id, session_id, mode, workflow_id, goal, message_id, status, error, created_at, updated_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, error = excluded.error, updated_at = excluded.updated_at, ended_at = excluded.ended_at`,
      w.id,
      w.sessionId,
      w.mode,
      w.workflowId ?? null,
      w.goal,
      w.messageId ?? null,
      w.status,
      w.error ?? null,
      w.createdAt,
      w.updatedAt,
      w.endedAt ?? null,
    );
    return w;
  }
  getWorkflowRun(id: string): WorkflowRun | undefined {
    const r = this.db.get<Row>('SELECT * FROM workflow_runs WHERE id = ?', id);
    return r ? this.workflowRun(r) : undefined;
  }
  listWorkflowRuns(sessionId: string): WorkflowRun[] {
    return this.db.all<Row>('SELECT * FROM workflow_runs WHERE session_id = ? ORDER BY created_at ASC', sessionId).map((r) => this.workflowRun(r));
  }
  listWorkflowRunsByStatus(status: WorkflowRun['status']): WorkflowRun[] {
    return this.db.all<Row>('SELECT * FROM workflow_runs WHERE status = ? ORDER BY created_at ASC', status).map((r) => this.workflowRun(r));
  }
  /** The finished task of a workflow step, if this run already completed it (used to resume without redoing work). */
  /** The latest attempt of a workflow step that did not finish (cut short by a restart or a stop), with any partial output. */
  unfinishedStep(runId: string, stepKey: string): { task: Task; partial?: string } | undefined {
    const r = this.db.get<Row>(`SELECT * FROM tasks WHERE workflow_run_id = ? AND step_key = ? AND status != 'completed' ORDER BY created_at DESC LIMIT 1`, runId, stepKey);
    if (!r) return undefined;
    const task = this.task(r);
    const run = this.db.get<Row>(`SELECT final_text FROM runs WHERE task_id = ? AND final_text IS NOT NULL AND final_text != '' ORDER BY started_at DESC LIMIT 1`, task.id);
    return { task, partial: task.resultFull ?? (run ? String(run.final_text) : undefined) };
  }

  completedStep(runId: string, stepKey: string): Task | undefined {
    const r = this.db.get<Row>(`SELECT * FROM tasks WHERE workflow_run_id = ? AND step_key = ? AND status = 'completed' ORDER BY created_at DESC LIMIT 1`, runId, stepKey);
    return r ? this.task(r) : undefined;
  }

  upsertWorkflow(w: WorkflowDefinition): WorkflowDefinition {
    this.db.run(
      `INSERT INTO workflows (id, name, description, builtin, steps, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, steps = excluded.steps, updated_at = excluded.updated_at`,
      w.id,
      w.name,
      w.description,
      w.builtin ? 1 : 0,
      j(w.steps),
      w.createdAt,
      w.updatedAt,
    );
    return w;
  }
  listWorkflows(): WorkflowDefinition[] {
    return this.db.all<Row>('SELECT * FROM workflows ORDER BY builtin DESC, name ASC').map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      builtin: Boolean(r.builtin),
      steps: p(r.steps, []),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }
  getWorkflow(id: string): WorkflowDefinition | undefined {
    return this.listWorkflows().find((w) => w.id === id);
  }
  deleteWorkflow(id: string): void {
    this.db.run('DELETE FROM workflows WHERE id = ? AND builtin = 0', id);
  }

  // ───────────── tools ─────────────
  upsertTool(t: RegisteredTool & { config?: Record<string, unknown> }): RegisteredTool {
    const now = nowIso();
    const { id, kind, name, description, enabled, validation, ...rest } = t;
    this.db.run(
      `INSERT INTO tools (id, kind, name, description, enabled, config, validation, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name, description = excluded.description, enabled = excluded.enabled,
         config = excluded.config, validation = excluded.validation, updated_at = excluded.updated_at`,
      id,
      kind,
      name,
      description,
      enabled ? 1 : 0,
      j(rest),
      validation ? j(validation) : null,
      now,
      now,
    );
    return t;
  }
  listTools(): RegisteredTool[] {
    return this.db.all<Row>('SELECT * FROM tools ORDER BY kind, name').map((r) => ({
      ...(p(r.config, {}) as Omit<RegisteredTool, 'id' | 'kind' | 'name' | 'description' | 'enabled' | 'validation'>),
      id: String(r.id),
      kind: r.kind as RegisteredTool['kind'],
      name: String(r.name),
      description: String(r.description),
      enabled: Boolean(r.enabled),
      validation: r.validation ? p(r.validation, undefined) : undefined,
    }));
  }
  getTool(id: string): RegisteredTool | undefined {
    return this.listTools().find((t) => t.id === id);
  }
  deleteTool(id: string): void {
    this.db.run('DELETE FROM tools WHERE id = ?', id);
  }

  // ───────────── usage insights ─────────────
  usageSummary(days: number): UsageSummary {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = this.db.all<Row>('SELECT provider_id, session_id, status, started_at, ended_at, usage FROM runs WHERE started_at >= ?', since);
    const byProvider: UsageSummary['byProvider'] = {};
    const byDayMap = new Map<string, { turns: number; minutes: number }>();
    const bySession = new Map<string, { turns: number; minutes: number }>();
    for (const r of rows) {
      const minutes = r.ended_at ? Math.max(0, (Date.parse(String(r.ended_at)) - Date.parse(String(r.started_at))) / 60_000) : 0;
      const usage = p<RunUsage>(r.usage, {});
      const pid = String(r.provider_id);
      const agg = (byProvider[pid] ??= { turns: 0, failed: 0, minutes: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costReported: false });
      agg.turns++;
      if (r.status === 'failed') agg.failed++;
      agg.minutes += minutes;
      agg.inputTokens += usage.inputTokens ?? 0;
      agg.outputTokens += usage.outputTokens ?? 0;
      if (typeof usage.costUsd === 'number') {
        agg.costUsd += usage.costUsd;
        agg.costReported = true;
      }
      const day = String(r.started_at).slice(0, 10);
      const d = byDayMap.get(day) ?? { turns: 0, minutes: 0 };
      d.turns++;
      d.minutes += minutes;
      byDayMap.set(day, d);
      const sid = String(r.session_id);
      const s = bySession.get(sid) ?? { turns: 0, minutes: 0 };
      s.turns++;
      s.minutes += minutes;
      bySession.set(sid, s);
    }
    const byDay: UsageSummary['byDay'] = [];
    for (let i = days - 1; i >= 0; i--) {
      const day = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      byDay.push({ day, ...(byDayMap.get(day) ?? { turns: 0, minutes: 0 }) });
    }
    const topSessions = [...bySession.entries()]
      .sort((a, b) => b[1].minutes - a[1].minutes || b[1].turns - a[1].turns)
      .slice(0, 8)
      .map(([sessionId, v]) => ({ sessionId, title: this.getSession(sessionId)?.title ?? sessionId, ...v }));
    return { days, byProvider, byDay, topSessions };
  }

  // ───────────── statistics (dashboard) ─────────────
  stats(): {
    projects: number;
    sessions: number;
    tasks: { total: number; completed: number; running: number; failed: number };
    interAgentMessages: number;
    runsToday: number;
    runsByProvider: Record<string, number>;
    activity: number[];
  } {
    const count = (sql: string, ...params: (string | number)[]) => Number(this.db.get<Row>(sql, ...params)?.n ?? 0);
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const byProvider: Record<string, number> = {};
    for (const r of this.db.all<Row>('SELECT provider_id AS p, COUNT(*) AS n FROM runs WHERE started_at >= ? GROUP BY provider_id', since)) {
      byProvider[String(r.p)] = Number(r.n);
    }
    const activity = new Array<number>(24).fill(0);
    const now = Date.now();
    for (const r of this.db.all<Row>('SELECT started_at AS s FROM runs WHERE started_at >= ?', since)) {
      const hoursAgo = Math.floor((now - Date.parse(String(r.s))) / 3_600_000);
      if (hoursAgo >= 0 && hoursAgo < 24) activity[23 - hoursAgo]! += 1;
    }
    return {
      projects: count('SELECT COUNT(*) AS n FROM projects'),
      sessions: count('SELECT COUNT(*) AS n FROM sessions'),
      tasks: {
        total: count("SELECT COUNT(*) AS n FROM tasks WHERE kind != 'user_turn'"),
        completed: count("SELECT COUNT(*) AS n FROM tasks WHERE kind != 'user_turn' AND status = 'completed'"),
        running: count("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('queued','running','input_required')"),
        failed: count("SELECT COUNT(*) AS n FROM tasks WHERE kind != 'user_turn' AND status IN ('failed','timed_out')"),
      },
      interAgentMessages: count("SELECT COUNT(*) AS n FROM messages WHERE sender NOT IN ('user','system') AND recipient NOT IN ('user','system','broadcast')"),
      runsToday: count('SELECT COUNT(*) AS n FROM runs WHERE started_at >= ?', startOfDay.toISOString()),
      runsByProvider: byProvider,
      activity,
    };
  }

  // ───────────── audit ─────────────
  audit(actor: string, action: string, target?: string, details?: unknown): void {
    this.db.run(
      'INSERT INTO audit_log (id, time, actor, action, target, details) VALUES (?, ?, ?, ?, ?, ?)',
      newId('aud'),
      nowIso(),
      actor,
      action,
      target ?? null,
      details === undefined ? null : j(details),
    );
  }
  listAudit(limit = 200): AuditEntry[] {
    return this.db.all<Row>('SELECT * FROM audit_log ORDER BY time DESC LIMIT ?', limit).map((r) => ({
      id: String(r.id),
      time: String(r.time),
      actor: String(r.actor),
      action: String(r.action),
      target: opt(r.target),
      details: r.details ? p(r.details, undefined) : undefined,
    }));
  }
}
