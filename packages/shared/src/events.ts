import type {
  AgentRun,
  ApprovalRequest,
  Participant,
  Project,
  ProviderInfo,
  RegisteredTool,
  Session,
  Task,
  TerminalInfo,
  TimelineItem,
  WorktreeInfo,
} from './model.js';

/** Events pushed from the engine to UI clients (JSON-RPC notifications with method "event"). */
export type EngineEvent =
  | { type: 'providers.updated'; providers: ProviderInfo[] }
  | { type: 'project.updated'; project: Project }
  | { type: 'project.removed'; projectId: string }
  | { type: 'session.updated'; session: Session }
  | { type: 'session.removed'; sessionId: string }
  | { type: 'participant.updated'; participant: Participant }
  | { type: 'timeline.upsert'; item: TimelineItem }
  | { type: 'timeline.delta'; sessionId: string; itemId: string; delta: string }
  | { type: 'task.updated'; task: Task }
  | { type: 'approval.updated'; approval: ApprovalRequest }
  | { type: 'run.updated'; run: AgentRun }
  | { type: 'worktree.updated'; worktree: WorktreeInfo }
  | { type: 'tool.updated'; tool: RegisteredTool }
  /** Open this sign-in page in the user's browser (OAuth for an MCP server they asked to sign in to). */
  | { type: 'tool.oauth'; toolId: string; url: string }
  | { type: 'terminal.created'; terminal: TerminalInfo }
  | { type: 'terminal.data'; terminalId: string; data: string }
  | { type: 'terminal.exit'; terminalId: string; exitCode: number | null }
  | { type: 'notice'; level: 'info' | 'success' | 'warning' | 'error'; message: string; sessionId?: string }
  | { type: 'log'; level: string; message: string; time: string; component?: string };

export type EngineEventType = EngineEvent['type'];
