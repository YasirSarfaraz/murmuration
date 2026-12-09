import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, FolderPlus, MessagesSquare, ShieldAlert } from 'lucide-react';
import type { StatsInfo } from '@alien/shared';
import { Bento, InnerCard, LiveDot, QuotaBar, Roll, Sparkline, Tray, TypingDots } from '../components/bento';
import { SignalMap } from '../components/SignalMap';
import { cn, MODE_INFO, resetIn, timeAgo } from '../lib/format';
import { rpc } from '../lib/rpc';
import { useApp, useSessions } from '../store/app';

/** Live map of the most recent session: the product's signature view, right where the day starts. */
function SignalTray() {
  const sessions = useApp((s) => s.sessions);
  const focus = useMemo(() => sessions.find((s) => s.status === 'running' || s.status === 'waiting_approval') ?? sessions[0], [sessions]);
  const data = useSessions((s) => (focus ? s.data[focus.id] : undefined));
  useEffect(() => {
    if (focus) void useSessions.getState().load(focus.id);
  }, [focus?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!focus) {
    return (
      <div className="flex h-full flex-col justify-center px-6">
        <h2 className="text-[17px] font-semibold">Agent signal map</h2>
        <p className="mt-1 max-w-md text-[12.5px] leading-relaxed text-muted">When agents consult, delegate to or review each other, the conversation is drawn here live: who asked whom, how often, and what is still in flight.</p>
      </div>
    );
  }
  return (
    <div className="flex h-full flex-col px-4 pt-3 pb-2">
      <div className="flex items-baseline gap-2">
        <h2 className="text-[14px] font-semibold">Agent signal map</h2>
        <button className="min-w-0 truncate text-[12px] text-accent hover:underline" onClick={() => useApp.getState().openSession(focus.id)}>
          {focus.title}
        </button>
        <span className="ml-auto shrink-0 text-[11px] text-faint">{focus.status === 'running' ? 'live' : `updated ${timeAgo(focus.updatedAt)}`}</span>
      </div>
      <div className="min-h-0 flex-1">
        {data ? <SignalMap participants={data.detail.participants} items={data.items} tasks={data.detail.tasks} compact /> : <div className="skeleton mt-2 h-[85%]" role="status" aria-label="Loading map" />}
      </div>
    </div>
  );
}

export function DashboardPage() {
  const providers = useApp((s) => s.providers);
  const projects = useApp((s) => s.projects);
  const sessions = useApp((s) => s.sessions);
  const approvals = useApp((s) => s.pendingApprovals);
  const connection = useApp((s) => s.connection);
  const [stats, setStats] = useState<StatsInfo>();
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const load = () => void rpc('stats.get', {}).then(setStats).catch(() => undefined);
    load();
    timer.current = window.setInterval(load, 15_000);
    return () => window.clearInterval(timer.current);
  }, [sessions.length, approvals.length]);

  // Show agents as soon as they are known: still-detecting ones say "checking…" instead of being hidden.
  const visible = providers.filter((p) => p.config.enabled && (p.install.state === 'installed' || (p.checking && p.install.state === 'unknown')));
  const ready = visible.filter((p) => p.install.state === 'installed' && p.auth.state === 'authenticated');
  const running = sessions.filter((s) => s.status === 'running' || s.status === 'waiting_approval');
  const recent = sessions.slice(0, 5);
  const withUsage = providers.filter((p) => p.config.enabled && p.usage && p.usage.windows.length > 0);
  const activity = stats?.activity ?? new Array(24).fill(0);
  const turns24 = activity.reduce((a, b) => a + b, 0);

  return (
    <div className="flex-1 overflow-y-auto" data-testid="dashboard">
      <div className="mx-auto max-w-[1180px] px-6 py-6">
        <Bento>
          {/* Agents and their sign-in state (dark emphasis card) */}
          <Tray variant="dark" col={4} row={5} contentClassName="flex flex-col p-5">
            <div className="flex items-center gap-2 text-[12px] font-medium opacity-80">
              <LiveDot tone={connection === 'connected' ? 'success' : 'warn'} />
              {connection === 'connected' ? 'Engine online' : 'Connecting…'}
            </div>
            <h2 className="numeral mt-4 text-[44px] leading-none font-semibold">
              <Roll value={ready.length} />
              <span className="ml-2 text-[15px] font-medium opacity-60">{ready.length === 1 ? 'agent ready' : 'agents ready'}</span>
            </h2>
            {/* Focusable so keyboard users can scroll a long list of agents and accounts. */}
            <ul tabIndex={0} aria-label="Agents" className="mt-5 min-h-0 flex-1 space-y-2.5 overflow-y-auto rounded-[10px] outline-none focus-visible:ring-2 focus-visible:ring-card-dark-fg/40">
              {visible.length === 0 && <li className="text-[12.5px] opacity-60">No agent detected yet. Open Agents to install or enable one.</li>}
              {visible.map((p) => (
                <li key={p.id} className="flex items-center gap-2.5 text-[13px]">
                  <LiveDot tone={p.auth.state === 'authenticated' ? 'success' : p.auth.state === 'unauthenticated' ? 'warn' : 'muted'} />
                  <span className="truncate font-medium">{p.displayName}</span>
                  <span className="ml-auto shrink-0 truncate text-[11.5px] opacity-55">
                    {p.checking && p.auth.state !== 'authenticated' ? 'checking…' : p.auth.state === 'authenticated' ? (p.auth.plan ?? 'signed in') : p.auth.state === 'unauthenticated' ? 'not signed in' : p.auth.state}
                  </span>
                </li>
              ))}
            </ul>
            <button
              onClick={() => (projects.length === 0 ? useApp.getState().setAddProjectOpen(true) : useApp.getState().setNewSessionOpen(true))}
              className="mt-4 flex h-11 shrink-0 items-center justify-center gap-2 rounded-full bg-card-dark-fg text-[13.5px] font-semibold text-card-dark transition-transform duration-[160ms] ease-[var(--ease-out)] active:scale-[0.97]"
            >
              {projects.length === 0 ? (
                <>
                  <FolderPlus className="size-4" /> Add a project
                </>
              ) : (
                <>
                  <MessagesSquare className="size-4" /> New session
                </>
              )}
            </button>
          </Tray>

          {/* Signature view: the live agent signal map */}
          <Tray variant="white" col={8} row={3}>
            <SignalTray />
          </Tray>

          {/* Activity (real agent turns per hour) */}
          <Tray col={5} row={2} contentClassName="flex flex-col p-4">
            <h2 className="text-[13px] font-semibold">
              <span className="numeral">
                <Roll value={turns24} />
              </span>{' '}
              agent turns in the last 24 hours
            </h2>
            <p className="text-[11.5px] text-muted">{stats ? `${stats.runsToday} today · ${stats.tasks.completed} agent tasks done · ${stats.interAgentMessages} messages between agents` : 'Loading…'}</p>
            <Sparkline values={activity} className="mt-auto h-[44px]" />
          </Tray>

          {/* Approvals */}
          <Tray col={3} row={2} className={cn(approvals.length > 0 && '!bg-accent-soft')} contentClassName="flex flex-col p-4">
            <h2 className={cn('text-[13px] font-semibold', approvals.length > 0 && 'text-accent')}>
              {approvals.length === 0 ? 'Nothing needs your approval' : `${approvals.length} approval${approvals.length === 1 ? '' : 's'} waiting`}
            </h2>
            {approvals.length > 0 ? (
              <div className="mt-auto space-y-1.5">
                {approvals.slice(0, 2).map((a) => (
                  <button key={a.id} className="card flex w-full items-center gap-2 px-2.5 py-2 text-left text-[12px] transition-transform duration-[160ms] ease-[var(--ease-out)] active:scale-[0.97]" onClick={() => useApp.getState().openSession(a.sessionId)}>
                    <ShieldAlert className={cn('size-4 shrink-0', a.risk === 'high' ? 'text-danger' : 'text-warn')} />
                    <span className="line-clamp-1 flex-1">{a.title}</span>
                    <ArrowRight className="size-3.5 text-muted" />
                  </button>
                ))}
              </div>
            ) : (
              <p className="mt-1 text-[11.5px] text-muted">Risky actions, merges and pushes stop here for your decision.</p>
            )}
          </Tray>

          {/* Subscription quota */}
          <Tray col={4} row={4} contentClassName="flex flex-col p-4">
            <h2 className="text-[13px] font-semibold">Subscription quota</h2>
            <div className="mt-3 space-y-3.5">
              {withUsage.length === 0 && <div className="text-[12px] text-muted">Quota appears after a provider reports it (Codex and Antigravity on refresh, Claude after its first run).</div>}
              {withUsage.flatMap((p) =>
                p.usage!.windows.slice(0, 2).map((w) => (
                  <QuotaBar
                    key={`${p.id}-${w.label}`}
                    label={
                      <span className="flex items-center gap-1.5">
                        <span className="size-2 rounded-full" style={{ background: p.color }} />
                        {p.displayName}
                        <span className="text-faint">· {w.label}</span>
                      </span>
                    }
                    percent={w.usedPercent}
                    hint={resetIn(w.resetsAt)}
                  />
                )),
              )}
            </div>
            <button className="mt-auto pt-2 text-left text-[12px] text-accent hover:underline" onClick={() => useApp.getState().navigate('usage')}>
              Usage per agent and account →
            </button>
          </Tray>

          {/* Active sessions */}
          <Tray variant="white" col={5} row={4} contentClassName="flex flex-col p-4">
            <div className="flex items-baseline">
              <h2 className="text-[13px] font-semibold">Working now</h2>
              <span className="ml-auto text-[11px] text-faint">{running.length} running</span>
            </div>
            <div className="mt-3 space-y-2">
              {running.length === 0 && <div className="text-[12.5px] text-muted">No agent is working right now.</div>}
              {running.slice(0, 5).map((s) => (
                <button key={s.id} onClick={() => useApp.getState().openSession(s.id)} className="flex w-full items-center gap-2.5 rounded-[12px] bg-panel-2 px-3 py-2.5 text-left transition-transform duration-[160ms] ease-[var(--ease-out)] active:scale-[0.97]">
                  {s.status === 'waiting_approval' ? <LiveDot tone="warn" /> : <TypingDots className="text-accent" />}
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{s.title}</span>
                  <span className="text-[11px] text-muted">{MODE_INFO[s.mode]?.label}</span>
                </button>
              ))}
            </div>
          </Tray>

          {/* Recent sessions */}
          <Tray col={3} row={4} contentClassName="flex flex-col p-3">
            <div className="flex items-center px-1">
              <h2 className="text-[13px] font-semibold">Recent</h2>
              <button className="ml-auto text-faint hover:text-fg" onClick={() => useApp.getState().setAddProjectOpen(true)} aria-label="Add project">
                <FolderPlus className="size-4" />
              </button>
            </div>
            <div className="mt-2 space-y-1.5">
              {recent.length === 0 && <InnerCard className="px-3 py-3 text-[12px] text-muted">Add a project, then start a session.</InnerCard>}
              {recent.map((s) => (
                <button key={s.id} onClick={() => useApp.getState().openSession(s.id)} className="card flex w-full flex-col px-3 py-2 text-left transition-transform duration-[160ms] ease-[var(--ease-out)] active:scale-[0.97]">
                  <span className="truncate text-[12.5px] font-medium">{s.title}</span>
                  <span className="text-[11px] text-faint">
                    {projects.find((p) => p.id === s.projectId)?.name} · {timeAgo(s.updatedAt)}
                  </span>
                </button>
              ))}
            </div>
          </Tray>
        </Bento>
      </div>
    </div>
  );
}
