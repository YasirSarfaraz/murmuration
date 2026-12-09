import { useState } from 'react';
import {
  Activity,
  Bot,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  FolderPlus,
  GitPullRequest,
  LayoutDashboard,
  MessagesSquare,
  Plus,
  Settings,
  SquareTerminal,
  Workflow,
  Wrench,
  ChartColumn,
  X,
} from 'lucide-react';
import { TypingDots } from '../components/bento';
import { StatusDot } from '../components/identity';
import { Badge, IconButton, Tip } from '../components/ui';
import { cn, timeAgo } from '../lib/format';
import { rpc } from '../lib/rpc';
import { act, useApp, type Page } from '../store/app';
import { XTermView } from '../features/terminal/XTermView';

const NAV: { page: Page; label: string; icon: typeof Bot }[] = [
  { page: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { page: 'session', label: 'Sessions', icon: MessagesSquare },
  { page: 'agents', label: 'Agents', icon: Bot },
  { page: 'review', label: 'Code review', icon: GitPullRequest },
  { page: 'workflows', label: 'Workflows', icon: Workflow },
  { page: 'tools', label: 'Tools', icon: Wrench },
  { page: 'usage', label: 'Usage', icon: ChartColumn },
  { page: 'terminals', label: 'Terminals', icon: SquareTerminal },
  { page: 'diagnostics', label: 'Diagnostics', icon: Activity },
];

/** Murmuration: a flock of dots moving as one (same mark as the app icon). */
function Logo() {
  return (
    <svg viewBox="2 4 28 22" className="size-5" aria-hidden>
      <defs>
        <linearGradient id="flock-g" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#5aa9ff" />
          <stop offset="1" stopColor="#3ddc97" />
        </linearGradient>
      </defs>
      <g fill="url(#flock-g)" opacity="0.45">
        <circle cx="9.10" cy="22.25" r="0.50" />
        <circle cx="11.85" cy="23.42" r="0.66" />
        <circle cx="14.60" cy="21.44" r="0.78" />
        <circle cx="17.35" cy="17.25" r="0.82" />
        <circle cx="20.10" cy="13.72" r="0.78" />
        <circle cx="22.85" cy="13.22" r="0.66" />
        <circle cx="25.60" cy="15.57" r="0.50" />
      </g>
      <g fill="url(#flock-g)">
        <circle cx="5.00" cy="15.93" r="0.70" />
        <circle cx="7.75" cy="18.65" r="1.00" />
        <circle cx="10.50" cy="19.82" r="1.33" />
        <circle cx="13.25" cy="17.84" r="1.56" />
        <circle cx="16.00" cy="13.65" r="1.65" />
        <circle cx="18.75" cy="10.12" r="1.56" />
        <circle cx="21.50" cy="9.62" r="1.33" />
        <circle cx="24.25" cy="11.97" r="1.00" />
        <circle cx="27.00" cy="14.92" r="0.70" />
      </g>
    </svg>
  );
}

export function TitleBar() {
  const connection = useApp((s) => s.connection);
  const engineMessage = useApp((s) => s.engineMessage);
  const pending = useApp((s) => s.pendingApprovals.length);
  const sessions = useApp((s) => s.sessions);
  const activeId = useApp((s) => s.activeSessionId);
  const projects = useApp((s) => s.projects);
  const session = sessions.find((s) => s.id === activeId);
  const project = projects.find((p) => p.id === session?.projectId);
  return (
    <header className="titlebar-drag flex h-[38px] shrink-0 items-center gap-3 border-b border-border bg-bg pr-[150px] pl-3">
      <Logo />
      <span className="text-[13px] font-semibold tracking-tight">Murmuration</span>
      {session && (
        <span className="truncate text-[12px] text-muted">
          {project?.name} <span className="text-faint">/</span> {session.title}
        </span>
      )}
      <div className="flex-1" />
      {pending > 0 && (
        <button className="no-drag" onClick={() => {
          const first = useApp.getState().pendingApprovals[0];
          if (first) useApp.getState().openSession(first.sessionId);
        }}>
          <Badge tone="warn" dot>
            {pending} approval{pending === 1 ? '' : 's'} waiting
          </Badge>
        </button>
      )}
      <Tip label={engineMessage ?? (connection === 'connected' ? 'Engine connected' : 'Connecting to the engine…')}>
        <span className="no-drag flex items-center gap-1.5 text-[11.5px] text-muted">
          <span className={cn('size-2 rounded-full', connection === 'connected' ? 'bg-success' : connection === 'connecting' ? 'bg-warn pulse' : 'bg-danger')} />
          {connection === 'connected' ? 'Engine' : engineMessage ?? 'Connecting…'}
        </span>
      </Tip>
    </header>
  );
}

export function NavRail() {
  const page = useApp((s) => s.page);
  const navigate = useApp((s) => s.navigate);
  const bottomOpen = useApp((s) => s.bottomOpen);
  const setBottom = useApp((s) => s.setBottom);
  return (
    <nav className="flex w-[52px] shrink-0 flex-col items-center gap-1 border-r border-border bg-bg py-2">
      {NAV.map(({ page: p, label, icon: Icon }) => (
        <Tip key={p} label={label} side="right">
          <button
            aria-label={label}
            onClick={() => navigate(p)}
            className={cn(
              'relative flex size-9 items-center justify-center rounded-lg text-muted transition-colors hover:bg-panel-2 hover:text-fg',
              page === p && 'bg-panel-2 text-fg before:absolute before:top-2 before:-left-[9px] before:h-5 before:w-[3px] before:rounded-r before:bg-accent',
            )}
          >
            <Icon className="size-[18px]" />
          </button>
        </Tip>
      ))}
      <div className="flex-1" />
      <Tip label={bottomOpen ? 'Hide panel' : 'Show terminals & logs'} side="right">
        <button aria-label="Toggle bottom panel" onClick={() => setBottom(!bottomOpen)} className={cn('flex size-9 items-center justify-center rounded-lg text-muted hover:bg-panel-2 hover:text-fg', bottomOpen && 'text-fg')}>
          <SquareTerminal className="size-[18px]" />
        </button>
      </Tip>
      <Tip label="Settings" side="right">
        <button aria-label="Settings" onClick={() => navigate('settings')} className={cn('flex size-9 items-center justify-center rounded-lg text-muted hover:bg-panel-2 hover:text-fg', page === 'settings' && 'bg-panel-2 text-fg')}>
          <Settings className="size-[18px]" />
        </button>
      </Tip>
    </nav>
  );
}

export function Sidebar() {
  const projects = useApp((s) => s.projects);
  const sessions = useApp((s) => s.sessions);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const activeProjectId = useApp((s) => s.activeProjectId);
  const page = useApp((s) => s.page);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  return (
    <aside className="flex w-[264px] shrink-0 flex-col border-r border-border bg-bg-sunken/50">
      <div className="flex items-center justify-between px-3 pt-3 pb-2">
        <span className="text-[11px] font-semibold tracking-[0.08em] text-faint uppercase">Projects</span>
        <div className="flex">
          <IconButton label="Add project" onClick={() => useApp.getState().setAddProjectOpen(true)}>
            <FolderPlus className="size-4" />
          </IconButton>
          <IconButton label="New session" onClick={() => useApp.getState().setNewSessionOpen(true)}>
            <Plus className="size-4" />
          </IconButton>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {projects.length === 0 && (
          <button className="mx-1 mt-2 w-[calc(100%-8px)] rounded-xl border border-dashed border-border px-3 py-4 text-left text-[12.5px] text-muted hover:border-accent/50 hover:text-fg" onClick={() => useApp.getState().setAddProjectOpen(true)}>
            <FolderPlus className="mb-1.5 size-5 text-accent" />
            Add your first project folder to start a session.
          </button>
        )}
        {projects.map((p) => {
          const projectSessions = sessions.filter((s) => s.projectId === p.id);
          const open = !collapsed[p.id];
          return (
            <div key={p.id} className="mb-1">
              <div className={cn('group flex items-center gap-1 rounded-lg px-1.5 py-1 text-[13px]', activeProjectId === p.id && 'text-fg')}>
                <button className="text-faint" onClick={() => setCollapsed({ ...collapsed, [p.id]: open })} aria-label={open ? 'Collapse' : 'Expand'}>
                  {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                </button>
                <FolderGit2 className={cn('size-4', p.isGitRepo ? 'text-accent' : 'text-faint')} />
                <button className="min-w-0 flex-1 truncate text-left font-medium" title={p.path} onClick={() => useApp.setState({ activeProjectId: p.id })}>
                  {p.name}
                </button>
                <IconButton
                  label="Remove project from Murmuration"
                  className="size-6 opacity-0 group-hover:opacity-100"
                  onClick={async () => {
                    const ok = await window.alien.confirm({ title: 'Remove project', message: `Remove “${p.name}” from Murmuration?`, detail: 'Sessions for this project are deleted from Murmuration. No files on disk are touched.', confirmLabel: 'Remove', danger: true });
                    if (ok) await act(() => rpc('projects.remove', { projectId: p.id }));
                  }}
                >
                  <X className="size-3.5" />
                </IconButton>
              </div>
              {open && (
                <ul className="ml-4 border-l border-border pl-2">
                  {projectSessions.length === 0 && <li className="px-2 py-1 text-[12px] text-faint">No sessions</li>}
                  {projectSessions.map((s) => (
                    <li key={s.id}>
                      <button
                        onClick={() => useApp.getState().openSession(s.id)}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] hover:bg-panel-2',
                          page === 'session' && activeSessionId === s.id ? 'bg-panel-2 text-fg' : 'text-muted',
                        )}
                      >
                        {s.status === 'running' ? <TypingDots className="w-4 text-accent" /> : <StatusDot status={s.status} />}
                        <span className="min-w-0 flex-1 truncate">{s.title}</span>
                        <span className="text-[10.5px] text-faint">{timeAgo(s.updatedAt)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}

export function BottomPanel() {
  const tab = useApp((s) => s.bottomTab);
  const setBottom = useApp((s) => s.setBottom);
  const terminals = useApp((s) => s.terminals);
  const activeTerminalId = useApp((s) => s.activeTerminalId);
  const logs = useApp((s) => s.logs);
  const current = terminals.find((t) => t.id === activeTerminalId) ?? terminals[terminals.length - 1];
  return (
    <div className="flex h-full flex-col border-t border-border bg-bg">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-2">
        {(['terminals', 'logs'] as const).map((t) => (
          <button key={t} onClick={() => setBottom(true, t)} className={cn('rounded-md px-2 py-0.5 text-[12px] capitalize', tab === t ? 'bg-panel-2 text-fg' : 'text-muted hover:text-fg')}>
            {t}
            {t === 'logs' && logs.length > 0 && <span className="ml-1 text-warn">{logs.length}</span>}
          </button>
        ))}
        {tab === 'terminals' && (
          <div className="ml-2 flex min-w-0 items-center gap-1 overflow-x-auto">
            {terminals.map((t) => (
              <button
                key={t.id}
                onClick={() => useApp.getState().setActiveTerminal(t.id)}
                className={cn('flex shrink-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-[11.5px]', current?.id === t.id ? 'bg-panel-2 text-fg' : 'text-muted hover:text-fg')}
              >
                <span className={cn('size-1.5 rounded-full', t.status === 'running' ? 'bg-accent' : 'bg-faint')} />
                {t.title}
                <X
                  className="size-3 hover:text-danger"
                  onClick={(e) => {
                    e.stopPropagation();
                    void act(() => rpc('terminals.kill', { terminalId: t.id })).then(() => useApp.setState((s) => ({ terminals: s.terminals.filter((x) => x.id !== t.id) })));
                  }}
                />
              </button>
            ))}
            <IconButton
              label="New terminal"
              className="size-6"
              onClick={async () => {
                const project = useApp.getState().projects.find((p) => p.id === useApp.getState().activeProjectId);
                const t = await act(() => rpc('terminals.create', { cwd: project?.path }));
                if (t) useApp.getState().setActiveTerminal(t.id);
              }}
            >
              <Plus className="size-3.5" />
            </IconButton>
          </div>
        )}
        <div className="flex-1" />
        <IconButton label="Close panel" className="size-6" onClick={() => setBottom(false)}>
          <X className="size-3.5" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1">
        {tab === 'terminals' ? (
          current ? (
            <XTermView key={current.id} terminalId={current.id} />
          ) : (
            <div className="p-4 text-[12.5px] text-muted">No terminals. Use + to open a shell in the current project.</div>
          )
        ) : (
          <div className="h-full overflow-y-auto p-2 font-mono text-[11.5px]">
            {logs.length === 0 && <div className="p-2 text-muted">No warnings or errors.</div>}
            {logs
              .slice()
              .reverse()
              .map((l, i) => (
                <div key={i} className="flex gap-2 px-1 py-0.5">
                  <span className="text-faint">{new Date(l.time).toLocaleTimeString()}</span>
                  <span className={l.level === 'error' ? 'text-danger' : 'text-warn'}>{l.level}</span>
                  <span className="text-faint">{l.component}</span>
                  <span className="selectable text-muted">{l.message}</span>
                </div>
              ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function Notices() {
  const notices = useApp((s) => s.notices);
  const dismiss = useApp((s) => s.dismiss);
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[360px] flex-col gap-2">
      {notices.map((n) => (
        <div
          key={n.id}
          className={cn(
            'pop-in pointer-events-auto flex items-start gap-2 rounded-[14px] border bg-bg-elev px-3 py-2.5 text-[12.5px] shadow-[var(--shadow-pop)]',
            n.level === 'error' ? 'border-danger/50' : n.level === 'warning' ? 'border-warn/50' : n.level === 'success' ? 'border-success/40' : 'border-border',
          )}
        >
          <span className={cn('mt-1 size-2 shrink-0 rounded-full', n.level === 'error' ? 'bg-danger' : n.level === 'warning' ? 'bg-warn' : n.level === 'success' ? 'bg-success' : 'bg-info')} />
          <span className="selectable flex-1">{n.message}</span>
          <button onClick={() => dismiss(n.id)} className="text-faint hover:text-fg" aria-label="Dismiss">
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
