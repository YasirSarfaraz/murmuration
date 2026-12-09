import * as z from 'zod';
import type {
  AgentMessage,
  AgentRun,
  AppInfo,
  AppSettings,
  ArtifactRef,
  ApprovalRequest,
  CheckpointInfo,
  GitStatus,
  MemoryEntry,
  Participant,
  Project,
  ProviderInfo,
  RegisteredTool,
  Session,
  Task,
  TerminalInfo,
  TimelineItem,
  WorkflowDefinition,
  WorkflowRun,
  WorktreeInfo,
} from './model.js';

/**
 * UI ↔ engine JSON-RPC contract. Params are validated with zod in the engine (the renderer is trusted code, but the
 * endpoint is reachable over loopback, so validation is defense in depth). Results are typed only.
 */

const id = z.string().min(1).max(200);
const text = z.string().max(200_000);

export const permissionProfileSchema = z.object({
  fileWrite: z.enum(['none', 'worktree', 'project']),
  shell: z.enum(['deny', 'ask', 'allowlist', 'allow']),
  shellAllowlist: z.array(z.string().max(300)).max(200),
  network: z.enum(['deny', 'ask', 'allow']),
  canDelegate: z.boolean(),
  toolAllowlist: z.array(z.string().max(200)).max(500),
  autoApproveReads: z.boolean(),
  additionalDirectories: z.array(z.string().max(1000)).max(20),
});

export const collaborationModeSchema = z.enum([
  'single',
  'lead_workers',
  'parallel',
  'debate',
  'consensus',
  'review',
  'automatic',
  'custom',
]);

export const sessionSettingsSchema = z.object({
  maxDelegationDepth: z.number().int().min(0).max(8),
  maxConcurrentRuns: z.number().int().min(1).max(16),
  maxTasks: z.number().int().min(1).max(500),
  maxTurnsPerTask: z.number().int().min(1).max(200),
  taskTimeoutSec: z.number().int().min(10).max(24 * 3600),
  syncWaitSec: z.number().int().min(5).max(3600),
  sessionBudgetMinutes: z.number().int().min(1).max(7 * 24 * 60),
  autoDeliverInbox: z.boolean(),
  debateRounds: z.number().int().min(1).max(6),
  reviewRounds: z.number().int().min(1).max(10),
  judgeParticipantId: z.string().max(100).optional(),
  useWorktrees: z.boolean(),
  skillPack: z.enum(['superpowers']).optional(),
});

export const participantInputSchema = z.object({
  providerId: id,
  id: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}$/)
    .optional(),
  role: z.enum(['lead', 'worker', 'consultant', 'reviewer', 'judge']),
  model: z.string().max(200).optional(),
  permissions: permissionProfileSchema.optional(),
});

const fileRefSchema = z.object({
  path: z.string().max(2000),
  startLine: z.number().int().optional(),
  endLine: z.number().int().optional(),
  note: z.string().max(2000).optional(),
});

export const rpcParamSchemas = {
  'app.info': z.object({}),
  'app.shutdown': z.object({}),
  'settings.get': z.object({}),
  'settings.update': z.object({ patch: z.record(z.string(), z.unknown()) }),

  'providers.list': z.object({}),
  'providers.refresh': z.object({ providerId: id.optional() }),
  'providers.configure': z.object({ providerId: id, patch: z.record(z.string(), z.unknown()) }),
  'providers.login': z.object({ providerId: id }),
  'providers.logout': z.object({ providerId: id }),
  'providers.install': z.object({ providerId: id }),
  'providers.test': z.object({ providerId: id }),
  'providers.addCustom': z.object({
    id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
    displayName: z.string().min(1).max(60),
    command: z.string().min(1).max(1000),
    args: z.array(z.string().max(500)).max(30),
    loginCommand: z.array(z.string().max(500)).max(30).optional(),
  }),
  'providers.removeCustom': z.object({ providerId: id }),
  'providers.addAccount': z.object({ providerId: id, label: z.string().min(1).max(40) }),
  'providers.removeAccount': z.object({ providerId: id, deleteHome: z.boolean() }),
  'providers.setApiKey': z.object({ providerId: id, apiKey: z.string().max(500).nullable() }),

  'projects.list': z.object({}),
  'projects.add': z.object({ path: z.string().min(1).max(2000), name: z.string().max(200).optional() }),
  'projects.create': z.object({ parentDir: z.string().min(1).max(2000), name: z.string().min(1).max(100), initGit: z.boolean() }),
  'projects.remove': z.object({ projectId: id }),
  'projects.update': z.object({ projectId: id, patch: z.record(z.string(), z.unknown()) }),
  'projects.files': z.object({ projectId: id, dir: z.string().max(2000).optional() }),

  'sessions.list': z.object({ projectId: id.optional() }),
  'sessions.get': z.object({ sessionId: id }),
  'sessions.create': z.object({
    projectId: id,
    title: z.string().max(200).optional(),
    mode: collaborationModeSchema,
    participants: z.array(participantInputSchema).min(1).max(8),
    primaryParticipantId: z.string().max(40).optional(),
    settings: sessionSettingsSchema.partial().optional(),
    workflowId: id.optional(),
  }),
  'sessions.update': z.object({
    sessionId: id,
    title: z.string().max(200).optional(),
    mode: collaborationModeSchema.optional(),
    primaryParticipantId: z.string().max(40).optional(),
    settings: sessionSettingsSchema.partial().optional(),
  }),
  'sessions.delete': z.object({ sessionId: id }),
  'sessions.timeline': z.object({ sessionId: id, afterSeq: z.number().int().optional(), limit: z.number().int().max(5000).optional() }),
  'sessions.messages': z.object({ sessionId: id }),
  'sessions.send': z.object({
    sessionId: id,
    content: text.min(1),
    target: z.string().max(40).optional(),
    files: z.array(fileRefSchema).max(50).optional(),
    /** Ids of images uploaded with attachments.add for this session. */
    images: z.array(z.string().regex(/^att_[a-z0-9]+$/)).max(8).optional(),
  }),
  'attachments.add': z.object({
    sessionId: id,
    name: z.string().min(1).max(200),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
    /** Base64 file content (at most 8 MB decoded). */
    data: z.string().max(12_000_000),
  }),
  'attachments.read': z.object({ sessionId: id, artifactId: z.string().regex(/^att_[a-z0-9]+$/) }),
  'sessions.stop': z.object({ sessionId: id }),
  'sessions.pause': z.object({ sessionId: id }),
  'sessions.resume': z.object({ sessionId: id }),
  'sessions.addParticipant': z.object({ sessionId: id, participant: participantInputSchema }),
  'sessions.updateParticipant': z.object({
    sessionId: id,
    participantId: z.string().max(40),
    role: z.enum(['lead', 'worker', 'consultant', 'reviewer', 'judge']).optional(),
    model: z.string().max(200).optional(),
    permissions: permissionProfileSchema.optional(),
  }),
  'sessions.removeParticipant': z.object({ sessionId: id, participantId: z.string().max(40) }),
  'sessions.runs': z.object({ sessionId: id }),
  'sessions.runWorkflow': z.object({ sessionId: id, content: text.min(1), workflowId: id.optional() }),

  'tasks.list': z.object({ sessionId: id }),
  'tasks.cancel': z.object({ taskId: id, reason: z.string().max(1000).optional() }),

  'approvals.list': z.object({ sessionId: id.optional() }),
  'approvals.respond': z.object({ approvalId: id, decision: z.enum(['allow_once', 'allow_session', 'deny']), reason: z.string().max(1000).optional() }),

  'terminals.list': z.object({}),
  'terminals.create': z.object({ profileId: z.string().max(60).optional(), cwd: z.string().max(2000).optional(), cols: z.number().int().optional(), rows: z.number().int().optional() }),
  'terminals.write': z.object({ terminalId: id, data: z.string().max(100_000) }),
  'terminals.resize': z.object({ terminalId: id, cols: z.number().int().min(10).max(1000), rows: z.number().int().min(2).max(500) }),
  'terminals.kill': z.object({ terminalId: id }),
  'terminals.buffer': z.object({ terminalId: id }),

  'git.status': z.object({ projectId: id, cwd: z.string().max(2000).optional() }),
  'git.diff': z.object({ projectId: id, cwd: z.string().max(2000).optional(), staged: z.boolean().optional(), ref: z.string().max(300).optional(), path: z.string().max(2000).optional() }),
  'git.log': z.object({ projectId: id, limit: z.number().int().max(500).optional(), ref: z.string().max(300).optional() }),
  'git.branches': z.object({ projectId: id }),
  'git.checkoutBranch': z.object({ projectId: id, branch: z.string().max(300), create: z.boolean().optional() }),
  'git.worktrees': z.object({ projectId: id }),
  'git.removeWorktree': z.object({ worktreeId: id }),
  'git.mergeWorktree': z.object({ worktreeId: id }),
  'git.checkpoint': z.object({ projectId: id, sessionId: id.optional(), description: z.string().max(500) }),
  'git.checkpoints': z.object({ projectId: id }),
  'git.rollback': z.object({ checkpointId: id }),
  'git.commit': z.object({ projectId: id, message: z.string().min(1).max(5000), cwd: z.string().max(2000).optional() }),

  'tests.run': z.object({ sessionId: id, command: z.string().max(1000).optional(), cwd: z.string().max(2000).optional() }),

  'memory.list': z.object({ projectId: id, sessionId: id.optional(), query: z.string().max(500).optional(), kind: z.string().max(40).optional(), limit: z.number().int().min(1).max(500).optional() }),
  'memory.get': z.object({ memoryId: id }),
  'memory.pin': z.object({ memoryId: id, pinned: z.boolean() }),
  'memory.digest': z.object({ sessionId: id }),
  /** Ask one of the session's agents (default: the lead) to write a session summary. Uses one agent turn. */
  'memory.summarize': z.object({ sessionId: id, participantId: z.string().max(40).optional() }),
  'memory.search': z.object({ projectId: id, query: z.string().min(1).max(500) }),
  'memory.write': z.object({
    projectId: id,
    scope: z.enum(['project', 'session', 'task']),
    scopeId: id,
    kind: z.enum(['decision', 'convention', 'finding', 'preference', 'test_result', 'artifact', 'todo', 'summary', 'note']),
    title: z.string().min(1).max(300),
    content: z.string().min(1).max(50_000),
    tags: z.array(z.string().max(60)).max(20).optional(),
  }),
  'memory.delete': z.object({ memoryId: id }),

  'workflows.list': z.object({}),
  'workflows.save': z.object({ workflow: z.custom<WorkflowDefinition>((v) => typeof v === 'object' && v !== null) }),
  'workflows.delete': z.object({ workflowId: id }),
  'workflows.runs': z.object({ sessionId: id }),
  'workflows.resumeRun': z.object({ runId: id }),
  'workflows.discardRun': z.object({ runId: id }),

  'tools.list': z.object({}),
  'tools.setEnabled': z.object({ toolId: id, enabled: z.boolean() }),
  'tools.validate': z.object({ toolId: id }),
  'tools.install': z.object({ toolId: id }),
  /** Resolve the exact commit / release of a catalog entry whose recipe has no fixed version (before Install). */
  'tools.resolvePin': z.object({ toolId: id }),
  'tools.uvStatus': z.object({}),
  /** Opens a terminal running `winget install --id astral-sh.uv -e` (after the user confirmed in the UI). */
  'tools.installUv': z.object({}),
  'tools.addCustom': z.object({
    name: z.string().regex(/^[a-z][a-z0-9_-]{1,40}$/),
    description: z.string().max(1000),
    command: z.array(z.string().max(1000)).min(1).max(40),
    argsDescription: z.string().max(4000).optional(),
    network: z.boolean(),
  }),
  'tools.remove': z.object({ toolId: id }),
  'tools.addMcpServer': z.object({
    name: z.string().regex(/^[a-z][a-z0-9_-]{1,40}$/),
    description: z.string().max(1000),
    transport: z.enum(['stdio', 'http']),
    command: z.string().max(1000).optional(),
    args: z.array(z.string().max(1000)).max(40).optional(),
    url: z.string().max(2000).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,80}$/), z.string().max(4000)).optional(),
    headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,80}$/), z.string().max(4000)).optional(),
    network: z.boolean(),
    /** Remote server that signs in with OAuth (the MCP authorization flow) instead of, or besides, secret headers. */
    oauth: z.boolean().optional(),
  }),
  'tools.setMcpToolEnabled': z.object({ toolId: id, tool: z.string().min(1).max(200), enabled: z.boolean() }),
  'tools.mcpSignIn': z.object({ toolId: id }),
  'tools.mcpSignOut': z.object({ toolId: id }),
  'tools.refreshCatalog': z.object({}),

  'diagnostics.get': z.object({}),
  'audit.list': z.object({ limit: z.number().int().max(1000).optional() }),
  'stats.get': z.object({}),
  'stats.usage': z.object({ days: z.number().int().min(1).max(90) }),
  'sessions.export': z.object({ sessionId: id, format: z.enum(['markdown', 'html']) }),
} as const;

/** Recorded agent turns aggregated per provider/account, per day and per session (only what the CLIs reported). */
export interface UsageSummary {
  days: number;
  byProvider: Record<string, { turns: number; failed: number; minutes: number; inputTokens: number; outputTokens: number; costUsd: number; costReported: boolean }>;
  byDay: { day: string; turns: number; minutes: number }[];
  topSessions: { sessionId: string; title: string; turns: number; minutes: number }[];
}

export interface StatsInfo {
  projects: number;
  sessions: number;
  activeSessions: number;
  tasks: { total: number; completed: number; running: number; failed: number };
  interAgentMessages: number;
  runsToday: number;
  runsByProvider: Record<string, number>;
  /** Agent turns per hour for the last 24 hours (oldest first). */
  activity: number[];
  approvalsPending: number;
}

export type RpcMethod = keyof typeof rpcParamSchemas;
export type RpcParams<M extends RpcMethod> = z.input<(typeof rpcParamSchemas)[M]>;

export interface DiagnosticsInfo {
  engine: { version: string; uptimeSec: number; pid: number; dataDir: string; dbSizeBytes: number; mcpUrl: string };
  providers: { id: string; install: string; auth: string; detail?: string }[];
  activeRuns: number;
  pendingApprovals: number;
  recentErrors: { time: string; message: string; component?: string }[];
  terminals: number;
  /** Where secrets (optional API keys) are stored: the OS vault, or memory only when it is unavailable. */
  credentialStore: 'windows-credential-manager' | 'memory';
}

export interface ProjectFileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
}

export interface GitLogEntry {
  sha: string;
  author: string;
  date: string;
  subject: string;
  trailers?: Record<string, string>;
}

export interface GitBranchInfo {
  name: string;
  current: boolean;
  upstream?: string;
  sha: string;
}

export interface MergeResult {
  merged: boolean;
  conflicts: string[];
  message: string;
  sha?: string;
}

export interface AuditEntry {
  id: string;
  time: string;
  actor: string;
  action: string;
  target?: string;
  details?: unknown;
}

export interface SessionDetail {
  session: Session;
  participants: Participant[];
  tasks: Task[];
  approvals: ApprovalRequest[];
}

export interface RpcResults {
  'app.info': AppInfo;
  'app.shutdown': { ok: true };
  'settings.get': AppSettings;
  'settings.update': AppSettings;

  'providers.list': ProviderInfo[];
  'providers.refresh': ProviderInfo[];
  'providers.configure': ProviderInfo;
  'providers.login': { terminalId?: string; url?: string; message: string };
  'providers.logout': { terminalId?: string; message: string };
  'providers.install': { terminalId?: string; message: string };
  'providers.test': { ok: boolean; message: string; durationMs: number };
  'providers.addCustom': ProviderInfo;
  'providers.removeCustom': { ok: true };
  'providers.addAccount': ProviderInfo;
  'providers.removeAccount': { ok: true; folderDeleted: boolean; folder: string };
  'providers.setApiKey': ProviderInfo;

  'projects.list': Project[];
  'projects.add': Project;
  'projects.create': Project;
  'projects.remove': { ok: true };
  'projects.update': Project;
  'projects.files': ProjectFileEntry[];

  'sessions.list': Session[];
  'sessions.get': SessionDetail;
  'sessions.create': SessionDetail;
  'sessions.update': SessionDetail;
  'sessions.delete': { ok: true };
  'sessions.timeline': TimelineItem[];
  'sessions.messages': AgentMessage[];
  /** `taskId` for a direct turn; `workflowRunId` when the session's mode routed the message to a workflow. */
  'sessions.send': { messageId: string; taskId?: string; workflowRunId?: string };
  'attachments.add': ArtifactRef;
  'attachments.read': { dataUrl: string; mimeType: string; bytes: number };
  'sessions.stop': { ok: true };
  'sessions.pause': { ok: true };
  'sessions.resume': { ok: true };
  'sessions.addParticipant': SessionDetail;
  'sessions.updateParticipant': SessionDetail;
  'sessions.removeParticipant': SessionDetail;
  'sessions.runs': AgentRun[];
  'sessions.runWorkflow': { workflowRunId: string };

  'tasks.list': Task[];
  'tasks.cancel': Task;

  'approvals.list': ApprovalRequest[];
  'approvals.respond': ApprovalRequest;

  'terminals.list': TerminalInfo[];
  'terminals.create': TerminalInfo;
  'terminals.write': { ok: true };
  'terminals.resize': { ok: true };
  'terminals.kill': { ok: true };
  'terminals.buffer': { data: string };

  'git.status': GitStatus;
  'git.diff': { patch: string; truncated: boolean };
  'git.log': GitLogEntry[];
  'git.branches': GitBranchInfo[];
  'git.checkoutBranch': GitStatus;
  'git.worktrees': WorktreeInfo[];
  'git.removeWorktree': { ok: true };
  'git.mergeWorktree': MergeResult;
  'git.checkpoint': CheckpointInfo;
  'git.checkpoints': CheckpointInfo[];
  'git.rollback': { ok: true; message: string };
  'git.commit': { sha: string };

  'tests.run': { passed: boolean; exitCode: number | null; output: string; durationMs: number };

  'memory.list': MemoryEntry[];
  'memory.get': { memory: MemoryEntry; usedBy: { taskId: string; title: string; assignee: string; sessionId: string; createdAt: string }[] };
  'memory.pin': MemoryEntry;
  'memory.digest': { memory: MemoryEntry | null };
  'memory.summarize': { memory: MemoryEntry };
  'memory.search': MemoryEntry[];
  'memory.write': MemoryEntry;
  'memory.delete': { ok: true };

  'workflows.list': WorkflowDefinition[];
  'workflows.save': WorkflowDefinition;
  'workflows.delete': { ok: true };
  'workflows.runs': WorkflowRun[];
  'workflows.resumeRun': { ok: true };
  'workflows.discardRun': { ok: true };

  'tools.list': RegisteredTool[];
  'tools.setEnabled': RegisteredTool;
  'tools.validate': RegisteredTool;
  'tools.install': { terminalId?: string; message: string };
  'tools.resolvePin': RegisteredTool;
  'tools.uvStatus': { installed: boolean; path?: string; winget: boolean };
  'tools.installUv': { terminalId: string };
  'tools.addCustom': RegisteredTool;
  'tools.remove': { ok: true };
  'tools.addMcpServer': RegisteredTool;
  'tools.setMcpToolEnabled': RegisteredTool;
  'tools.mcpSignIn': RegisteredTool;
  'tools.mcpSignOut': RegisteredTool;
  'tools.refreshCatalog': RegisteredTool[];

  'diagnostics.get': DiagnosticsInfo;
  'audit.list': AuditEntry[];
  'stats.get': StatsInfo;
  'stats.usage': UsageSummary;
  'sessions.export': { fileName: string; content: string };
}

/** JSON-RPC 2.0 envelopes used on the /ui WebSocket. */
export interface RpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface RpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface RpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export const RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unauthorized: -32001,
  notFound: -32004,
  conflict: -32009,
  limit: -32029,
} as const;

export class RpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}
