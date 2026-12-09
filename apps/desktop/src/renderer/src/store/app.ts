import { create } from 'zustand';
import type {
  AgentRun,
  AppInfo,
  AppSettings,
  CollaborationMode,
  RegisteredTool,
  ApprovalRequest,
  EngineEvent,
  Participant,
  Project,
  ProviderInfo,
  Session,
  SessionDetail,
  Task,
  TerminalInfo,
  TimelineItem,
  WorktreeInfo,
} from '@alien/shared';
import { crossfade } from '../lib/motion';
import { engine, rpc, type ConnectionState } from '../lib/rpc';

export type Page = 'dashboard' | 'session' | 'agents' | 'review' | 'workflows' | 'tools' | 'usage' | 'terminals' | 'settings' | 'diagnostics';
export type BottomTab = 'terminals' | 'logs' | 'tests';

export interface Notice {
  id: number;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

export interface LogLine {
  time: string;
  level: string;
  message: string;
  component?: string;
}

interface AppState {
  connection: ConnectionState;
  engineMessage?: string;
  info?: AppInfo;
  settings?: AppSettings;
  providers: ProviderInfo[];
  projects: Project[];
  sessions: Session[];
  page: Page;
  activeSessionId?: string;
  activeProjectId?: string;
  notices: Notice[];
  pendingApprovals: ApprovalRequest[];
  rightOpen: boolean;
  bottomOpen: boolean;
  bottomTab: BottomTab;
  logs: LogLine[];
  terminals: TerminalInfo[];
  activeTerminalId?: string;
  /** Tool registry (loaded by the Tools page, kept fresh by tool.updated events). */
  tools: RegisteredTool[];
  worktrees: Record<string, WorktreeInfo>;
  newSessionOpen: boolean;
  /** Pre-selections for the next New session dialog (e.g. from the Workflow builder). */
  newSessionPreset?: { mode?: CollaborationMode; workflowId?: string };
  addProjectOpen: boolean;

  navigate(page: Page): void;
  openSession(sessionId: string): void;
  notify(level: Notice['level'], message: string): void;
  dismiss(id: number): void;
  setRight(open: boolean): void;
  setBottom(open: boolean, tab?: BottomTab): void;
  setActiveTerminal(id?: string): void;
  setNewSessionOpen(open: boolean, preset?: { mode?: CollaborationMode; workflowId?: string }): void;
  setAddProjectOpen(open: boolean): void;
  refreshAll(): Promise<void>;
  applyTheme(theme: AppSettings['theme']): Promise<void>;
}

let noticeSeq = 0;

export const useApp = create<AppState>((set, get) => ({
  connection: 'connecting',
  providers: [],
  projects: [],
  sessions: [],
  page: 'dashboard',
  notices: [],
  pendingApprovals: [],
  rightOpen: true,
  bottomOpen: false,
  bottomTab: 'terminals',
  logs: [],
  terminals: [],
  worktrees: {},
  newSessionOpen: false,
  tools: [],
  addProjectOpen: false,

  navigate: (page) => set({ page }),
  openSession: (sessionId) => {
    const s = get().sessions.find((x) => x.id === sessionId);
    set({ page: 'session', activeSessionId: sessionId, activeProjectId: s?.projectId ?? get().activeProjectId });
    void useSessions.getState().load(sessionId);
  },
  notify: (level, message) => {
    const id = ++noticeSeq;
    set((s) => ({ notices: [...s.notices.slice(-4), { id, level, message }] }));
    setTimeout(() => get().dismiss(id), level === 'error' ? 9000 : 5000);
  },
  dismiss: (id) => set((s) => ({ notices: s.notices.filter((n) => n.id !== id) })),
  setRight: (open) => set({ rightOpen: open }),
  setBottom: (open, tab) => set((s) => ({ bottomOpen: open, bottomTab: tab ?? s.bottomTab })),
  setActiveTerminal: (id) => set({ activeTerminalId: id }),
  setNewSessionOpen: (open, preset) => set({ newSessionOpen: open, newSessionPreset: open ? preset : undefined }),
  setAddProjectOpen: (open) => set({ addProjectOpen: open }),

  refreshAll: async () => {
    const [info, settings, providers, projects, sessions, approvals, terminals] = await Promise.all([
      rpc('app.info', {}),
      rpc('settings.get', {}),
      rpc('providers.list', {}),
      rpc('projects.list', {}),
      rpc('sessions.list', {}),
      rpc('approvals.list', {}),
      rpc('terminals.list', {}),
    ]);
    set({
      info,
      settings,
      providers,
      projects,
      sessions,
      pendingApprovals: approvals.filter((a) => a.status === 'pending'),
      terminals,
      activeProjectId: get().activeProjectId ?? projects[0]?.id,
    });
    await get().applyTheme(settings.theme);
    const active = get().activeSessionId;
    if (active) void useSessions.getState().load(active, true);
  },

  applyTheme: async (theme) => {
    let dark = theme === 'dark';
    try {
      dark = await window.alien.setTheme(theme);
    } catch {
      dark = theme !== 'light';
    }
    // Large colour areas change with the soft curve (crossfade), never an instant swap.
    if (document.documentElement.classList.contains('dark') !== dark) crossfade(() => document.documentElement.classList.toggle('dark', dark));
  },
}));

// ───────────────────────────── per-session data ─────────────────────────────

export interface SessionData {
  detail: SessionDetail;
  items: TimelineItem[];
  stream: Record<string, string>;
  runs: AgentRun[];
}

interface SessionsState {
  data: Record<string, SessionData>;
  load(sessionId: string, force?: boolean): Promise<void>;
  patch(sessionId: string, fn: (d: SessionData) => SessionData): void;
}

export const useSessions = create<SessionsState>((set, get) => ({
  data: {},
  load: async (sessionId, force) => {
    if (get().data[sessionId] && !force) return;
    const [detail, items, runs] = await Promise.all([
      rpc('sessions.get', { sessionId }),
      rpc('sessions.timeline', { sessionId }),
      rpc('sessions.runs', { sessionId }),
    ]);
    set((s) => ({ data: { ...s.data, [sessionId]: { detail, items, stream: {}, runs } } }));
  },
  patch: (sessionId, fn) => {
    const current = get().data[sessionId];
    if (!current) return;
    set((s) => ({ data: { ...s.data, [sessionId]: fn(current) } }));
  },
}));

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

function upsertParticipant(list: Participant[], p: Participant): Participant[] {
  const i = list.findIndex((x) => x.id === p.id);
  if (i < 0) return [...list, p];
  const next = list.slice();
  next[i] = p;
  return next;
}

function upsertTimeline(items: TimelineItem[], item: TimelineItem): TimelineItem[] {
  const i = items.findIndex((x) => x.id === item.id);
  if (i >= 0) {
    const next = items.slice();
    next[i] = item;
    return next;
  }
  if (items.length === 0 || items[items.length - 1]!.seq < item.seq) return [...items, item];
  return [...items, item].sort((a, b) => a.seq - b.seq);
}

/** Route engine events into the stores. */
export function handleEngineEvent(event: EngineEvent): void {
  const app = useApp.getState();
  const sessions = useSessions.getState();
  switch (event.type) {
    case 'providers.updated':
      useApp.setState({ providers: event.providers });
      return;
    case 'project.updated':
      useApp.setState((s) => ({ projects: upsertById(s.projects, event.project) }));
      return;
    case 'project.removed':
      useApp.setState((s) => ({ projects: s.projects.filter((p) => p.id !== event.projectId) }));
      return;
    case 'session.updated': {
      useApp.setState((s) => ({ sessions: [event.session, ...s.sessions.filter((x) => x.id !== event.session.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }));
      sessions.patch(event.session.id, (d) => ({ ...d, detail: { ...d.detail, session: event.session } }));
      return;
    }
    case 'session.removed':
      useApp.setState((s) => ({
        sessions: s.sessions.filter((x) => x.id !== event.sessionId),
        activeSessionId: s.activeSessionId === event.sessionId ? undefined : s.activeSessionId,
        page: s.activeSessionId === event.sessionId ? 'dashboard' : s.page,
      }));
      return;
    case 'participant.updated':
      sessions.patch(event.participant.sessionId, (d) => ({ ...d, detail: { ...d.detail, participants: upsertParticipant(d.detail.participants, event.participant) } }));
      return;
    case 'timeline.upsert':
      sessions.patch(event.item.sessionId, (d) => {
        const stream = { ...d.stream };
        const data = event.item.data;
        if ((data.kind === 'agent_output' || data.kind === 'reasoning') && !data.streaming) delete stream[event.item.id];
        return { ...d, items: upsertTimeline(d.items, event.item), stream };
      });
      return;
    case 'timeline.delta':
      sessions.patch(event.sessionId, (d) => {
        const item = d.items.find((i) => i.id === event.itemId);
        const base = d.stream[event.itemId] ?? (item && (item.data.kind === 'agent_output' || item.data.kind === 'reasoning') ? item.data.text : '');
        return { ...d, stream: { ...d.stream, [event.itemId]: base + event.delta } };
      });
      return;
    case 'task.updated':
      sessions.patch(event.task.sessionId, (d) => ({ ...d, detail: { ...d.detail, tasks: upsertById<Task>(d.detail.tasks, event.task) } }));
      return;
    case 'approval.updated': {
      const a = event.approval;
      useApp.setState((s) => ({
        pendingApprovals: a.status === 'pending' ? upsertById(s.pendingApprovals, a) : s.pendingApprovals.filter((x) => x.id !== a.id),
      }));
      sessions.patch(a.sessionId, (d) => ({ ...d, detail: { ...d.detail, approvals: upsertById(d.detail.approvals, a) } }));
      return;
    }
    case 'run.updated':
      sessions.patch(event.run.sessionId, (d) => ({ ...d, runs: upsertById(d.runs, event.run) }));
      return;
    case 'worktree.updated':
      useApp.setState((s) => ({ worktrees: { ...s.worktrees, [event.worktree.id]: event.worktree } }));
      return;
    case 'tool.updated':
      useApp.setState((s) => ({ tools: upsertById(s.tools, event.tool) }));
      return;
    case 'tool.oauth':
      // The user pressed Sign in on this server; its sign-in page opens in their browser (main checks the URL scheme).
      void window.alien?.openExternal(event.url).catch(() => useApp.getState().notify('error', 'Could not open the sign-in page in your browser.'));
      return;
    case 'terminal.created':
      useApp.setState((s) => ({ terminals: upsertById(s.terminals, event.terminal) }));
      return;
    case 'terminal.exit':
      useApp.setState((s) => ({ terminals: s.terminals.map((t) => (t.id === event.terminalId ? { ...t, status: 'exited', exitCode: event.exitCode } : t)) }));
      return;
    case 'terminal.data':
      terminalDataListeners.get(event.terminalId)?.forEach((l) => l(event.data));
      return;
    case 'notice':
      app.notify(event.level, event.message);
      return;
    case 'log':
      useApp.setState((s) => ({ logs: [...s.logs.slice(-499), { time: event.time, level: event.level, message: event.message, component: event.component }] }));
      return;
    default:
      return;
  }
}

/** Terminal output is streamed straight to xterm instances, not through React state. */
const terminalDataListeners = new Map<string, Set<(data: string) => void>>();
export function onTerminalData(terminalId: string, listener: (data: string) => void): () => void {
  const set = terminalDataListeners.get(terminalId) ?? new Set();
  set.add(listener);
  terminalDataListeners.set(terminalId, set);
  return () => set.delete(listener);
}

export function bootEngineConnection(): void {
  engine.onEvent(handleEngineEvent);
  engine.onState((state) => {
    useApp.setState({ connection: state });
    if (state === 'connected') void useApp.getState().refreshAll().catch((err: Error) => useApp.getState().notify('error', err.message));
  });
  window.alien.onEngineStatus((status) => {
    useApp.setState({ engineMessage: status.state === 'ready' ? undefined : status.message ?? status.state });
  });
  engine.start();
}

/** Run an engine call and surface failures as notices. */
export async function act<T>(fn: () => Promise<T>, success?: string): Promise<T | undefined> {
  try {
    const result = await fn();
    if (success) useApp.getState().notify('success', success);
    return result;
  } catch (err) {
    useApp.getState().notify('error', (err as Error).message);
    return undefined;
  }
}
