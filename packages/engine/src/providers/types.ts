import type {
  ApprovalKind,
  AuthState,
  DriverKind,
  ModelInfo,
  PermissionProfile,
  ProviderCapabilities,
  ProviderConfig,
  RiskLevel,
  RunUsage,
  ToolKind,
  ToolStatus,
  UsageSnapshot,
  VerificationState,
} from '@alien/shared';
import type { Logger } from '../observability/logger.js';

/** Declarative description of a provider. ACP agents need only a manifest (no code). */
export interface ProviderManifest {
  id: string;
  displayName: string;
  vendor: string;
  color: string;
  description: string;
  driver: DriverKind;
  verification: VerificationState;
  verificationNote?: string;
  /** Executable names (without extension on Windows) and extra absolute candidate locations. */
  binaries: { names: string[]; extraPaths?: string[] };
  versionArgs?: string[];
  /** Base launch arguments for the driver (e.g. ACP: ["--acp"]). */
  launchArgs: string[];
  launchEnv?: Record<string, string>;
  /** Login/logout run in a ConPTY terminal, relative to the resolved binary. */
  login?: { args: string[]; notes?: string };
  logout?: { args: string[]; notes?: string };
  /** How auth status is determined (only supported mechanisms). */
  authProbe: 'claude-auth-status' | 'codex-app-server' | 'credential-manager' | 'acp' | 'none';
  /** Windows Credential Manager target used by the credential-manager probe ("service:account"). */
  credentialTarget?: { service: string; account: string };
  install?: { command?: string[]; url?: string; notes?: string };
  /** Optional CLI subcommand listing models as "id<TAB>label" lines (e.g. `agy models`). */
  cliModels?: { args: string[] };
  /** Optional CLI subcommand reporting quota as "label<TAB>kind<TAB>NN%<TAB>resetISO" lines (e.g. `agy usage`). */
  cliUsage?: { args: string[]; percentMeans: 'remaining' | 'used' };
  staticModels?: ModelInfo[];
  capabilities: ProviderCapabilities;
  limitations: string[];
  custom?: boolean;
  /**
   * How an additional account is isolated: environment variables pointing the CLI at a per-account home folder
   * (value = sub-folder of the account home, '' for the folder itself). Absent: multiple accounts unsupported.
   */
  accountHome?: { vars: Record<string, string>; verified: boolean; note?: string };
  /** Why additional accounts are not possible (shown in the UI). */
  accountsUnsupported?: string;
  /** Set on account manifests derived from a base provider. */
  account?: { baseId: string; label: string; home: string };
}

export interface DetectResult {
  installed: boolean;
  path?: string;
  version?: string;
  error?: string;
}

export interface AuthResult {
  state: AuthState;
  method?: string;
  plan?: string;
  account?: string;
  detail?: string;
  expiresAt?: string;
}

/** A permission request raised natively by a provider, normalized for the PermissionManager. */
export interface NativePermissionRequest {
  kind: ApprovalKind;
  toolName: string;
  title: string;
  details: string;
  command?: string;
  paths: string[];
  risk?: RiskLevel;
  /** Raw tool input (for policy evaluation and display). */
  input?: unknown;
  /** Provider offers a "remember for session" choice. */
  sessionScopeAvailable: boolean;
}

export interface PermissionDecision {
  behavior: 'allow' | 'deny';
  scope: 'once' | 'session';
  message?: string;
}

export type PermissionHandler = (request: NativePermissionRequest) => Promise<PermissionDecision>;

export interface McpAttachment {
  /** MCP server name as seen by the agent (tools appear as mcp__<name>__<tool> in Claude). */
  name: string;
  url: string;
  token: string;
  /** Tool call timeout the agent's MCP client should allow (seconds). */
  toolTimeoutSec: number;
}

export interface CreateSessionOptions {
  binary: string;
  config: ProviderConfig;
  cwd: string;
  model?: string;
  effort?: string;
  /** Native session id to resume (Claude session id, Codex thread id, ACP session id). */
  resumeId?: string;
  /** Instructions appended to the provider's own system prompt (identity, collaboration protocol). */
  instructions?: string;
  /** The participant handle inside the Murmuration session (e.g. "reviewer"). Real drivers do not need it. */
  agentHandle?: string;
  /** Skill/plugin folders attached for this session only (each holds .claude-plugin/plugin.json and skills/). */
  pluginDirs?: string[];
  mcp?: McpAttachment;
  permissions: PermissionProfile;
  additionalDirectories: string[];
  permissionHandler: PermissionHandler;
  logger: Logger;
  /** Directory for per-run scratch files (e.g. MCP config files). */
  runDir: string;
  transcript?: (direction: 'in' | 'out' | 'err', line: string) => void;
  apiKey?: string;
}

export interface TurnImage {
  /** Absolute path of the image file (inside the app's attachments folder). */
  path: string;
  mimeType: string;
}

export interface TurnInput {
  text: string;
  /** Images for this turn; drivers send them in the provider's own format or report that they cannot. */
  images?: TurnImage[];
}

export interface TurnResult {
  status: 'completed' | 'failed' | 'cancelled';
  text: string;
  error?: string;
  usage?: RunUsage;
  nativeSessionId?: string;
}

export type AgentEvent =
  | { type: 'session'; nativeSessionId: string; model?: string }
  | { type: 'turn_started' }
  | { type: 'text_delta'; itemId: string; delta: string }
  | { type: 'text_completed'; itemId: string; text: string; phase?: 'commentary' | 'final' }
  | { type: 'reasoning_delta'; itemId: string; delta: string }
  | { type: 'reasoning_completed'; itemId: string; text: string }
  | {
      type: 'tool_started';
      itemId: string;
      toolName: string;
      title: string;
      toolKind: ToolKind;
      input?: string;
      files?: string[];
    }
  | { type: 'tool_output'; itemId: string; delta: string }
  | { type: 'tool_completed'; itemId: string; status: ToolStatus; output?: string; title?: string }
  | { type: 'plan'; entries: { content: string; status: 'pending' | 'in_progress' | 'completed' }[] }
  | { type: 'usage'; usage: RunUsage }
  | { type: 'rate_limit'; snapshot: UsageSnapshot }
  | { type: 'notice'; level: 'info' | 'warning' | 'error'; text: string }
  | { type: 'turn_completed'; result: TurnResult }
  | { type: 'exit'; code: number | null; signal?: string | null };

export type AgentEventListener = (event: AgentEvent) => void;

/** One native conversation with a provider (Claude session, Codex thread, ACP session). */
export interface AgentSession {
  readonly providerId: string;
  readonly nativeSessionId: string | undefined;
  readonly busy: boolean;
  readonly alive: boolean;
  onEvent(listener: AgentEventListener): () => void;
  /** Runs one turn; resolves when the turn completes, fails or is cancelled. */
  send(input: TurnInput): Promise<TurnResult>;
  /** Injects text into a running turn. Returns false when the provider does not support it. */
  steer(text: string): Promise<boolean>;
  /** Cancels the running turn (protocol-level first, process kill as fallback). */
  interrupt(): Promise<void>;
  dispose(): Promise<void>;
}

export interface ProviderDriver {
  readonly kind: DriverKind;
  /** Detect installation (binary + version). */
  detect(manifest: ProviderManifest, config: ProviderConfig): Promise<DetectResult>;
  authStatus(manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<AuthResult>;
  listModels(manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<ModelInfo[]>;
  usage?(manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<UsageSnapshot | undefined>;
  createSession(manifest: ProviderManifest, options: CreateSessionOptions): Promise<AgentSession>;
  /** Quick end-to-end check (short prompt or protocol handshake). */
  test?(manifest: ProviderManifest, binary: string, config: ProviderConfig, logger: Logger): Promise<{ ok: boolean; message: string }>;
}

export const EMPTY_CAPABILITIES: ProviderCapabilities = {
  streaming: false,
  multiTurnProcess: false,
  resume: false,
  cancel: false,
  steer: false,
  permissionRequests: false,
  modelDiscovery: false,
  usage: false,
  contextWindow: false,
  mcp: false,
  toolEvents: false,
  images: false,
  sandbox: false,
  loginFlow: false,
  logoutFlow: false,
  reasoning: false,
};
