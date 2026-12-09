/**
 * Domain model shared by the engine, the desktop UI and tests.
 * These are plain data shapes (JSON-serializable). Persistence and wire formats both use them.
 */

// ───────────────────────────── Providers ─────────────────────────────

export type ProviderId = string;
export type DriverKind = 'claude-stream' | 'codex-appserver' | 'acp' | 'mock';
/** 'partial': some roles/features were verified live; `verificationNote` says which. */
export type VerificationState = 'verified' | 'partial' | 'unverified';

/** Feature flags. A provider that lacks a feature reports `false`; the app never simulates missing features. */
export interface ProviderCapabilities {
  streaming: boolean;
  multiTurnProcess: boolean;
  resume: boolean;
  cancel: boolean;
  steer: boolean;
  permissionRequests: boolean;
  modelDiscovery: boolean;
  usage: boolean;
  contextWindow: boolean;
  mcp: boolean;
  toolEvents: boolean;
  images: boolean;
  sandbox: boolean;
  loginFlow: boolean;
  logoutFlow: boolean;
  reasoning: boolean;
}

export type InstallState = 'installed' | 'not_installed' | 'error' | 'unknown';
export type AuthState = 'authenticated' | 'unauthenticated' | 'unknown' | 'error';

export interface ModelInfo {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  contextWindow?: number;
}

export interface UsageWindow {
  label: string;
  usedPercent: number;
  resetsAt?: string;
  windowMinutes?: number;
}

export interface UsageSnapshot {
  providerId: ProviderId;
  /** Which supported mechanism produced this snapshot (e.g. "codex account/rateLimits/read"). */
  source: string;
  windows: UsageWindow[];
  plan?: string;
  updatedAt: string;
  note?: string;
}

export interface ProviderConfig {
  enabled: boolean;
  model?: string;
  effort?: string;
  binaryPath?: string;
  extraArgs: string[];
  /** Extra environment variables for the provider process (non-secret). */
  env: Record<string, string>;
  /** Load the user's own MCP servers/plugins into agent runs (off by default: least privilege). */
  useUserMcpServers: boolean;
  /** Optional API-key mode (key stored in Windows Credential Manager). Off by default. */
  apiKeyMode: boolean;
}

export interface ProviderInstallInfo {
  state: InstallState;
  path?: string;
  version?: string;
  error?: string;
  installHint?: string;
  installCommand?: string[];
  docsUrl?: string;
}

export interface ProviderAuthInfo {
  state: AuthState;
  method?: string;
  plan?: string;
  /** Masked account label (never a token). */
  account?: string;
  detail?: string;
  checkedAt?: string;
  expiresAt?: string;
  canLogin: boolean;
  canLogout: boolean;
}

/** An additional account of a provider: the same CLI, isolated in its own home folder with its own sign-in. */
export interface ProviderAccountRef {
  baseId: ProviderId;
  label: string;
  /** Folder the CLI uses as its home for this account (its own config and sign-in, managed by the CLI). */
  home: string;
}

export interface ProviderInfo {
  id: ProviderId;
  displayName: string;
  vendor: string;
  color: string;
  driver: DriverKind;
  verification: VerificationState;
  /** What was verified against the real CLI, and when. */
  verificationNote?: string;
  description: string;
  install: ProviderInstallInfo;
  auth: ProviderAuthInfo;
  capabilities: ProviderCapabilities;
  models: ModelInfo[];
  defaultModel?: string;
  usage?: UsageSnapshot;
  limitations: string[];
  config: ProviderConfig;
  /** True for providers added by the user (custom ACP agents). */
  custom: boolean;
  /** Detection / auth / model checks are in progress. */
  checking: boolean;
  /** Set when this entry is an additional signed-in account of another provider. */
  account?: ProviderAccountRef;
  /** Whether this provider can have additional accounts, and how well that is verified. */
  accounts: { supported: boolean; verified: boolean; note?: string };
}

// ───────────────────────────── Projects ─────────────────────────────

export interface ProjectSettings {
  testCommand?: string;
  defaultBranch?: string;
  conventions?: string;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  isGitRepo: boolean;
  createdAt: string;
  lastOpenedAt?: string;
  settings: ProjectSettings;
}

// ───────────────────────────── Permissions ─────────────────────────────

export type FileWriteScope = 'none' | 'worktree' | 'project';
export type ShellPolicy = 'deny' | 'ask' | 'allowlist' | 'allow';
export type NetworkPolicy = 'deny' | 'ask' | 'allow';

export interface PermissionProfile {
  fileWrite: FileWriteScope;
  shell: ShellPolicy;
  /** Command prefixes allowed without asking when shell === 'allowlist' (e.g. "npm test", "git status"). */
  shellAllowlist: string[];
  network: NetworkPolicy;
  canDelegate: boolean;
  /** Tool registry ids this agent may run through `run_tool` ('*' = every enabled tool). */
  toolAllowlist: string[];
  autoApproveReads: boolean;
  additionalDirectories: string[];
}

// ───────────────────────────── Sessions ─────────────────────────────

export type CollaborationMode =
  | 'single'
  | 'lead_workers'
  | 'parallel'
  | 'debate'
  | 'consensus'
  | 'review'
  | 'automatic'
  | 'custom';

export type SessionStatus = 'idle' | 'running' | 'waiting_approval' | 'paused' | 'interrupted' | 'error';

export interface SessionSettings {
  maxDelegationDepth: number;
  maxConcurrentRuns: number;
  maxTasks: number;
  maxTurnsPerTask: number;
  taskTimeoutSec: number;
  syncWaitSec: number;
  sessionBudgetMinutes: number;
  autoDeliverInbox: boolean;
  debateRounds: number;
  reviewRounds: number;
  judgeParticipantId?: string;
  /** Use isolated git worktrees for delegated write tasks. */
  useWorktrees: boolean;
  /** Optional skill pack attached to agents that support it (Claude Code: --plugin-dir; Codex: extra skill roots). */
  skillPack?: 'superpowers';
}

export interface Session {
  id: string;
  projectId: string;
  title: string;
  mode: CollaborationMode;
  primaryParticipantId: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  settings: SessionSettings;
  summary?: string;
  workflowId?: string;
  /** Git branch the session works on (if the project is a repository). */
  baseBranch?: string;
}

export type ParticipantRole = 'lead' | 'worker' | 'consultant' | 'reviewer' | 'judge';
export type ParticipantStatus = 'idle' | 'working' | 'waiting' | 'blocked' | 'error' | 'offline';

export interface Participant {
  /** Stable per-session handle used by agents and the UI, e.g. "claude", "codex", "gemini", "claude-2". */
  id: string;
  sessionId: string;
  providerId: ProviderId;
  displayName: string;
  role: ParticipantRole;
  model?: string;
  permissions: PermissionProfile;
  status: ParticipantStatus;
  color: string;
  statusDetail?: string;
}

// ───────────────────────────── Messages & tasks ─────────────────────────────

export type MessageType =
  | 'user'
  | 'delegation'
  | 'consultation'
  | 'question'
  | 'response'
  | 'progress'
  | 'review_request'
  | 'review_feedback'
  | 'disagreement'
  | 'clarification'
  | 'completion'
  | 'error'
  | 'cancellation'
  | 'system';

export type MessageStatus = 'pending' | 'delivered' | 'read' | 'answered' | 'failed' | 'cancelled';

export interface FileRef {
  path: string;
  startLine?: number;
  endLine?: number;
  note?: string;
}

export interface ArtifactRef {
  id: string;
  kind: 'diff' | 'file' | 'test_result' | 'text' | 'link' | 'image';
  title: string;
  uri?: string;
  content?: string;
  /** Images attached by the user (stored in the app's attachments folder). */
  mimeType?: string;
  bytes?: number;
}

export interface AgentMessage {
  id: string;
  sessionId: string;
  taskId?: string;
  parentTaskId?: string;
  inReplyTo?: string;
  /** 'user' | 'system' | participant id */
  from: string;
  /** 'user' | 'broadcast' | participant id */
  to: string;
  type: MessageType;
  content: string;
  summary?: string;
  files: FileRef[];
  artifacts: ArtifactRef[];
  status: MessageStatus;
  createdAt: string;
}

export type TaskKind = 'user_turn' | 'delegation' | 'consultation' | 'question' | 'review' | 'workflow_step';
export type TaskStatus = 'queued' | 'running' | 'input_required' | 'completed' | 'failed' | 'cancelled' | 'timed_out';

export interface Task {
  id: string;
  sessionId: string;
  parentTaskId?: string;
  rootTaskId: string;
  kind: TaskKind;
  requester: string;
  assignee: string;
  title: string;
  instructions: string;
  acceptanceCriteria?: string;
  status: TaskStatus;
  depth: number;
  writeAccess: boolean;
  worktreeId?: string;
  resultSummary?: string;
  resultFull?: string;
  error?: string;
  turns: number;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  deadlineAt?: string;
  /** Message that created this task. */
  requestMessageId?: string;
  /** Message that answered/completed this task. */
  responseMessageId?: string;
  /** Shared-memory entries that were included in this task's hand-off. */
  contextMemoryIds?: string[];
  /** Workflow run and deterministic step key (lets an interrupted run resume without redoing finished steps). */
  workflowRunId?: string;
  stepKey?: string;
}

export type WorkflowRunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface WorkflowRun {
  id: string;
  sessionId: string;
  mode: CollaborationMode;
  workflowId?: string;
  goal: string;
  messageId?: string;
  status: WorkflowRunStatus;
  error?: string;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export const TERMINAL_TASK_STATES: readonly TaskStatus[] = ['completed', 'failed', 'cancelled', 'timed_out'];

// ───────────────────────────── Agent runs (turns) ─────────────────────────────

export type RunStatus = 'starting' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface RunUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  costUsd?: number;
  contextWindow?: number;
  model?: string;
}

/** One prompt → completion cycle of a participant (a "turn"). */
export interface AgentRun {
  id: string;
  sessionId: string;
  participantId: string;
  providerId: ProviderId;
  taskId?: string;
  nativeSessionId?: string;
  cwd: string;
  status: RunStatus;
  startedAt: string;
  endedAt?: string;
  error?: string;
  usage?: RunUsage;
  finalText?: string;
}

// ───────────────────────────── Approvals ─────────────────────────────

export type ApprovalKind =
  | 'command'
  | 'file_write'
  | 'file_read'
  | 'network'
  | 'tool'
  | 'git'
  | 'merge'
  | 'push'
  | 'install'
  | 'other';

export type ApprovalDecision = 'allow_once' | 'allow_session' | 'deny';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';
export type RiskLevel = 'low' | 'medium' | 'high';

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  participantId: string;
  runId?: string;
  kind: ApprovalKind;
  title: string;
  details: string;
  command?: string;
  paths: string[];
  risk: RiskLevel;
  status: ApprovalStatus;
  decision?: ApprovalDecision;
  options: ApprovalDecision[];
  reason?: string;
  createdAt: string;
  decidedAt?: string;
}

// ───────────────────────────── Timeline ─────────────────────────────

export type TimelineKind =
  | 'message'
  | 'agent_output'
  | 'reasoning'
  | 'tool'
  | 'approval'
  | 'task'
  | 'status'
  | 'plan'
  | 'test'
  | 'diff';

export type ToolKind = 'read' | 'edit' | 'execute' | 'search' | 'fetch' | 'mcp' | 'agent' | 'think' | 'other';
export type ToolStatus = 'running' | 'completed' | 'failed' | 'denied';

export interface TimelineItem {
  id: string;
  sessionId: string;
  seq: number;
  kind: TimelineKind;
  /** 'user' | 'system' | participant id */
  actor: string;
  runId?: string;
  taskId?: string;
  messageId?: string;
  approvalId?: string;
  data: TimelineData;
  createdAt: string;
  updatedAt: string;
}

export type TimelineData =
  | { kind: 'message'; message: AgentMessage }
  | { kind: 'agent_output'; text: string; streaming: boolean; recipient?: string }
  | { kind: 'reasoning'; text: string; streaming: boolean }
  | {
      kind: 'tool';
      toolName: string;
      title: string;
      toolKind: ToolKind;
      status: ToolStatus;
      input?: string;
      output?: string;
      files?: string[];
      nativeId?: string;
    }
  | { kind: 'approval'; approval: ApprovalRequest }
  | { kind: 'task'; task: Task }
  | { kind: 'status'; level: 'info' | 'warning' | 'error'; text: string }
  | { kind: 'plan'; entries: { content: string; status: 'pending' | 'in_progress' | 'completed' }[] }
  | { kind: 'test'; command: string; passed: boolean; exitCode: number | null; output: string; durationMs: number }
  | { kind: 'diff'; title: string; files: { path: string; additions: number; deletions: number }[]; patch?: string };

// ───────────────────────────── Memory ─────────────────────────────

export type MemoryScope = 'project' | 'session' | 'task';
export type MemoryKind =
  | 'decision'
  | 'convention'
  | 'finding'
  | 'preference'
  | 'test_result'
  | 'artifact'
  | 'todo'
  | 'summary'
  | 'note';

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  scopeId: string;
  projectId: string;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
  source: string;
  createdAt: string;
  updatedAt: string;
  /** Pinned memories rank first in searches and hand-offs. */
  pinned?: boolean;
}

// ───────────────────────────── Git ─────────────────────────────

export interface GitFileStatus {
  path: string;
  index: string;
  worktree: string;
  origPath?: string;
}

export interface GitStatus {
  isRepo: boolean;
  branch?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
  clean: boolean;
  headSha?: string;
}

export interface WorktreeInfo {
  id: string;
  projectId: string;
  sessionId?: string;
  taskId?: string;
  participantId?: string;
  path: string;
  branch: string;
  baseRef: string;
  status: 'active' | 'merged' | 'removed' | 'conflicted';
  createdAt: string;
}

export interface CheckpointInfo {
  id: string;
  projectId: string;
  sessionId?: string;
  ref: string;
  sha: string;
  description: string;
  createdAt: string;
}

// ───────────────────────────── Terminals ─────────────────────────────

export interface TerminalInfo {
  id: string;
  title: string;
  shell: string;
  cwd: string;
  purpose: 'shell' | 'login' | 'logout' | 'install' | 'agent' | 'task';
  providerId?: string;
  status: 'running' | 'exited';
  exitCode?: number | null;
  createdAt: string;
}

// ───────────────────────────── Workflows ─────────────────────────────

export interface WorkflowStep {
  id: string;
  title: string;
  /** Participant id, or a role placeholder resolved at run time: "@lead", "@reviewer", "@judge", "@all". */
  assignee: string;
  prompt: string;
  dependsOn: string[];
  worktree: boolean;
  writeAccess: boolean;
  verification?: string[];
  position?: { x: number; y: number };
}

export interface WorkflowDefinition {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  steps: WorkflowStep[];
  createdAt: string;
  updatedAt: string;
}

// ───────────────────────────── Tool registry ─────────────────────────────

export type ToolSourceKind = 'builtin' | 'mcp_server' | 'project_script' | 'cli_anything' | 'curated' | 'custom';

export interface RegisteredTool {
  id: string;
  kind: ToolSourceKind;
  name: string;
  description: string;
  enabled: boolean;
  /** Custom tools: the fixed argv prefix; the agent's arguments are appended (never passed through a shell). */
  command?: string[];
  /** JSON schema-like description of arguments (for agents). */
  argsDescription?: string;
  network: boolean;
  /** What is known about data leaving the machine; shown before install and before enabling. */
  networkNote?: string;
  installed: boolean;
  version?: string;
  validation?: { ok: boolean; checkedAt: string; message: string };
  source?: {
    homepage?: string;
    sourceUrl?: string;
    installCommand?: string;
    category?: string;
    requires?: string;
    license?: string;
    /** Catalog snapshot revision the install is pinned to. */
    pinnedRevision?: string;
  };
  /** Built-in tools that only read the workspace run without an approval prompt. */
  readOnly?: boolean;
  /** Isolated, pinned install (uv tool) for curated and CLI-Anything tools; absent when it cannot be pinned. */
  install?: { spec: string; entryPoint: string };
  /** Why a catalog entry cannot be installed from the app (unpinned third-party source, shell recipe, …). */
  installBlockedReason?: string;
  /**
   * The recipe names no fixed version (a third-party git repository, or a PyPI package without a version): Murmuration
   * resolves the exact commit or release when the user clicks Install, shows it, and installs exactly that.
   */
  pinAtInstall?: { kind: 'git'; repo: string; subdirectory?: string; entryPoint: string } | { kind: 'pypi'; name: string; entryPoint: string };
  /** External MCP server source: how to reach it, the tools it offers, and which of them agents may use. */
  mcp?: McpServerSource;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  /** JSON schema of the tool's arguments, as the server reported it. */
  inputSchema?: unknown;
}

export interface McpServerSource {
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  /** Names of environment variables / HTTP headers whose values are kept in Windows Credential Manager. */
  envNames: string[];
  headerNames: string[];
  /** Tools reported by the last successful validation. */
  tools: McpToolInfo[];
  /** Tools the user enabled individually (nothing is enabled by default). */
  enabledTools: string[];
  /** OAuth sign-in (remote servers): the fixed loopback port of the registered redirect URI, and the last sign-in. */
  oauth?: { port: number; signedInAt?: string };
}

// ───────────────────────────── Settings ─────────────────────────────

export type ThemePreference = 'dark' | 'light' | 'system';

export interface AppSettings {
  theme: ThemePreference;
  defaultMode: CollaborationMode;
  defaultPrimaryProvider?: ProviderId;
  maxConcurrentRuns: number;
  maxConcurrentRunsPerProvider: number;
  defaultSessionSettings: SessionSettings;
  defaultPermissions: { lead: PermissionProfile; worker: PermissionProfile; consultant: PermissionProfile; reviewer: PermissionProfile };
  terminalProfiles: TerminalProfile[];
  defaultTerminalProfile: string;
  worktreeRoot?: string;
  telemetry: false;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export interface TerminalProfile {
  id: string;
  name: string;
  command: string;
  args: string[];
  available?: boolean;
}

export interface AppInfo {
  version: string;
  dataDir: string;
  platform: string;
  arch: string;
  node: string;
  electron?: string;
  engineStartedAt: string;
  mcpUrl: string;
}
