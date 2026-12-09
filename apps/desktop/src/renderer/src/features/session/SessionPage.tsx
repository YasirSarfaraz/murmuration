import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowRight, Download, FlaskConical, GitBranch, History, PanelRightClose, PanelRightOpen, RotateCcw, Trash2, TriangleAlert } from 'lucide-react';
import { DropdownMenu } from 'radix-ui';
import type { Participant, Session, Task, TimelineItem, WorkflowRun } from '@alien/shared';
import { Roll } from '../../components/bento';
import { SignalMap } from '../../components/SignalMap';
import { AgentChip, StatusDot } from '../../components/identity';
import { Badge, Button, EmptyState, IconButton, Spinner } from '../../components/ui';
import { cn, MESSAGE_TYPE_LABEL, MODE_INFO, timeAgo } from '../../lib/format';
import { rpc } from '../../lib/rpc';
import { act, useApp, useSessions } from '../../store/app';
import { Composer } from './Composer';
import { SessionSidebar } from './SessionSidebar';
import { TimelineRow } from './TimelineItems';

function showHeaderFor(items: TimelineItem[], index: number): boolean {
  const item = items[index]!;
  if (item.kind !== 'agent_output') return false;
  for (let i = index - 1; i >= 0; i--) {
    const prev = items[i]!;
    if (prev.kind === 'status' || prev.kind === 'reasoning') continue;
    if (prev.kind === 'tool' || prev.kind === 'plan') {
      if (prev.actor === item.actor && prev.runId === item.runId) continue;
      return true;
    }
    return !(prev.kind === 'agent_output' && prev.actor === item.actor && prev.runId === item.runId);
  }
  return true;
}

type View = 'timeline' | 'agents';

/** Inter-agent traffic: messages between agents (or from the workflow runner to an agent) and task cards. */
function isAgentTraffic(item: TimelineItem): boolean {
  if (item.data.kind === 'task') return true;
  if (item.data.kind !== 'message') return false;
  const m = item.data.message;
  return m.from !== 'user' && m.to !== 'user';
}

/** Who talked to whom, with message types: the communication panel's summary (real timeline data only). */
/** `items` is the agent-to-agent traffic; the map also gets the full `timeline` so your own messages draw their edges too. */
function TrafficSummary({ items, timeline, participants, tasks: allTasks }: { items: TimelineItem[]; timeline: TimelineItem[]; participants: Participant[]; tasks: Task[] }) {
  const { flows, messages, tasks, open } = useMemo(() => {
    const map = new Map<string, { from: string; to: string; count: number; types: Set<string>; last: string }>();
    let messages = 0;
    let tasks = 0;
    let open = 0;
    for (const item of items) {
      if (item.data.kind === 'task') {
        tasks++;
        if (!['completed', 'failed', 'cancelled', 'timed_out'].includes(item.data.task.status)) open++;
        continue;
      }
      if (item.data.kind !== 'message') continue;
      const m = item.data.message;
      messages++;
      const key = `${m.from}→${m.to}`;
      const f = map.get(key) ?? { from: m.from, to: m.to, count: 0, types: new Set<string>(), last: m.createdAt };
      f.count++;
      f.types.add(m.type);
      f.last = m.createdAt > f.last ? m.createdAt : f.last;
      map.set(key, f);
    }
    return { flows: [...map.values()].sort((a, b) => b.count - a.count), messages, tasks, open };
  }, [items]);
  return (
    <div className="border-b border-border bg-bg-sunken/40 px-5 py-3">
      <div className="tray-white mx-auto mb-[10px] max-w-4xl px-2 pt-1" aria-label="Agent signal map">
        <SignalMap participants={participants} items={timeline} tasks={allTasks} />
      </div>
      <div className="mx-auto flex max-w-4xl gap-[10px]">
        <div className="tray grid w-[200px] shrink-0 grid-cols-3 gap-1 p-2 text-center">
          {[
            { n: messages, l: messages === 1 ? 'message' : 'messages' },
            { n: tasks, l: tasks === 1 ? 'task' : 'tasks' },
            { n: open, l: 'open' },
          ].map((s) => (
            <div key={s.l} className="card py-1.5">
              <div className="numeral text-[17px] font-semibold">
                <Roll value={s.n} />
              </div>
              <div className="text-[10.5px] text-muted">{s.l}</div>
            </div>
          ))}
        </div>
        <div className="tray min-w-0 flex-1 p-2">
          {flows.length === 0 ? (
            <div className="px-2 py-2 text-[12px] text-muted">No agent-to-agent messages yet. They appear here when an agent consults, delegates or asks for a review.</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {flows.slice(0, 8).map((f) => (
                <div key={`${f.from}→${f.to}`} className="card flex items-center gap-1.5 px-2.5 py-1.5 text-[12px]" title={`Last ${timeAgo(f.last)}`}>
                  <AgentChip short actor={f.from} participants={participants} />
                  <ArrowRight className="size-3 text-faint" />
                  <AgentChip short actor={f.to} participants={participants} />
                  <span className="numeral font-semibold">{f.count}</span>
                  <span className="text-faint">{[...f.types].map((t) => MESSAGE_TYPE_LABEL[t] ?? t).join(' · ')}</span>
                </div>
              ))}
              {flows.length > 8 && <span className="self-center px-1 text-[11.5px] text-faint">+{flows.length - 8} more</span>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Timeline({ sessionId, view }: { sessionId: string; view: View }) {
  const data = useSessions((s) => s.data[sessionId]);
  const parentRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const all = data?.items;
  const items = useMemo(() => (view === 'agents' ? (all ?? []).filter(isAgentTraffic) : (all ?? [])), [all, view]);
  const participants = data?.detail.participants ?? [];
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 64,
    overscan: 10,
    getItemKey: (i) => items[i]!.id,
  });
  const streamSize = useMemo(() => Object.values(data?.stream ?? {}).reduce((n, s) => n + s.length, 0), [data?.stream]);

  useLayoutEffect(() => {
    if (atBottom && items.length) virtualizer.scrollToIndex(items.length - 1, { align: 'end' });
  }, [items.length, streamSize, atBottom, virtualizer]);

  if (!data) return <div className="flex flex-1 items-center justify-center"><Spinner /></div>;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {view === 'agents' && <TrafficSummary items={items} timeline={data.items} participants={participants} tasks={data.detail.tasks} />}
      <div className="relative min-h-0 flex-1">
      <div
        ref={parentRef}
        className="h-full overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget;
          setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
        }}
      >
        {items.length === 0 ? (
          view === 'agents' ? (
            <EmptyState icon={<History className="size-8" />} title="No agent traffic yet">
              Consultations, delegations, reviews and their answers between agents show up here.
            </EmptyState>
          ) : (
            <EmptyState icon={<History className="size-8" />} title="No messages yet">
              Describe the task below. The primary agent works on it and brings in the other participants when that helps.
            </EmptyState>
          )
        ) : (
          <div className="relative mx-auto max-w-4xl px-5 py-4" style={{ height: virtualizer.getTotalSize() + 32 }}>
            {virtualizer.getVirtualItems().map((v) => {
              const item = items[v.index]!;
              return (
                <div key={v.key} data-index={v.index} ref={virtualizer.measureElement} className="absolute right-5 left-5" style={{ transform: `translateY(${v.start}px)` }}>
                  {/* Only items that just arrived get the expo reveal; scrolling back never re-animates history. */}
                  <div className={Date.now() - Date.parse(item.createdAt) < 2500 ? 'reveal' : undefined}>
                    <TimelineRow item={item} participants={participants} stream={data.stream[item.id]} showHeader={showHeaderFor(items, v.index)} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {!atBottom && items.length > 0 && (
        <button
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-bg-elev px-3 py-1 text-[12px] shadow-lg hover:border-border-strong"
          onClick={() => {
            setAtBottom(true);
            virtualizer.scrollToIndex(items.length - 1, { align: 'end' });
          }}
        >
          <ArrowDown className="size-3.5" /> Latest
        </button>
      )}
      </div>
    </div>
  );
}

const RUN_LABEL: Record<string, string> = { review: 'Implement & review', parallel: 'Parallel', debate: 'Debate', consensus: 'Consensus', automatic: 'Automatic', custom: 'Custom workflow' };

/** A workflow run that was interrupted by a restart or failed can be resumed; finished steps are reused. */
function WorkflowBanner({ session }: { session: Session }) {
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [busy, setBusy] = useState<string>();
  useEffect(() => {
    void rpc('workflows.runs', { sessionId: session.id })
      .then(setRuns)
      .catch(() => setRuns([]));
  }, [session.id, session.status, session.updatedAt]);
  const run = runs.at(-1);
  if (!run || (run.status !== 'interrupted' && run.status !== 'failed')) return null;
  const doIt = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    await act(fn, ok);
    setBusy(undefined);
    setRuns(await rpc('workflows.runs', { sessionId: session.id }).catch(() => runs));
  };
  const interrupted = run.status === 'interrupted';
  return (
    <div className="enter-pop mx-5 mt-3 flex items-center gap-3 rounded-[14px] border border-warn/30 bg-warn-soft px-4 py-2.5 text-[12.5px]" role="status">
      <TriangleAlert className="size-4 shrink-0 text-warn" />
      <div className="min-w-0 flex-1">
        <span className="font-semibold">{RUN_LABEL[run.mode] ?? run.mode} run {interrupted ? 'was interrupted' : 'stopped with a failure'}.</span>{' '}
        <span className="text-muted">{interrupted ? 'Resuming keeps the steps it already finished and runs the rest.' : `${run.error ? `${run.error} ` : ''}Retrying keeps the finished steps and runs the failed ones again.`}</span>
      </div>
      <Button size="sm" variant="primary" icon={<RotateCcw className="size-3.5" />} loading={busy === 'resume'} onClick={() => void doIt('resume', () => rpc('workflows.resumeRun', { runId: run.id }), interrupted ? 'Workflow resumed' : 'Retrying the workflow')}>
        {interrupted ? 'Resume' : 'Retry'}
      </Button>
      <Button size="sm" variant="ghost" loading={busy === 'discard'} onClick={() => void doIt('discard', () => rpc('workflows.discardRun', { runId: run.id }), 'Workflow run discarded')}>
        Discard
      </Button>
    </div>
  );
}

/** Export menu: a redacted transcript as Markdown or a standalone HTML page, saved where the user chooses. */
function ExportMenu({ sessionId }: { sessionId: string }) {
  const exportAs = async (format: 'markdown' | 'html') => {
    const out = await act(() => rpc('sessions.export', { sessionId, format }));
    if (!out) return;
    const saved = await window.alien.saveText({
      defaultName: out.fileName,
      content: out.content,
      filters: format === 'markdown' ? [{ name: 'Markdown', extensions: ['md'] }] : [{ name: 'Web page', extensions: ['html'] }],
    });
    if (saved) useApp.getState().notify('success', `Saved ${saved}`);
  };
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <IconButton label="Export session">
          <Download className="size-4" />
        </IconButton>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={6} className="menu-content z-50 min-w-[200px] rounded-[12px] border border-border bg-bg-elev p-1 shadow-[var(--shadow-pop)]">
          <DropdownMenu.Label className="px-2.5 py-1.5 text-[11px] text-faint">Export (secrets are redacted)</DropdownMenu.Label>
          <DropdownMenu.Item className="cursor-default rounded-[8px] px-2.5 py-1.5 text-[12.5px] outline-none data-[highlighted]:bg-panel-2" onSelect={() => void exportAs('markdown')}>
            Markdown (.md)
          </DropdownMenu.Item>
          <DropdownMenu.Item className="cursor-default rounded-[8px] px-2.5 py-1.5 text-[12.5px] outline-none data-[highlighted]:bg-panel-2" onSelect={() => void exportAs('html')}>
            Web page (.html)
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** Segmented control (white thumb glides on the spring, as in the bento skill). */
function ViewSwitch({ value, onChange, agentCount }: { value: View; onChange: (v: View) => void; agentCount: number }) {
  const options: { v: View; label: string }[] = [
    { v: 'timeline', label: 'Timeline' },
    { v: 'agents', label: `Agent traffic${agentCount ? ` · ${agentCount}` : ''}` },
  ];
  const index = options.findIndex((o) => o.v === value);
  return (
    <div className="relative flex h-8 rounded-[10px] bg-track/70 p-[3px]" role="tablist" aria-label="Session view">
      <div
        className="absolute top-[3px] bottom-[3px] rounded-[8px] bg-panel shadow-[0_1px_2px_rgba(0,0,0,.08),0_3px_8px_rgba(0,0,0,.06)] transition-[left] duration-[240ms] ease-[var(--ease-out)]"
        style={{ width: 'calc((100% - 6px) / 2)', left: `calc(3px + (100% - 6px) / 2 * ${index})` }}
      />
      {options.map((o) => (
        <button
          key={o.v}
          role="tab"
          aria-selected={value === o.v}
          onClick={() => onChange(o.v)}
          className={cn('relative min-w-[118px] px-3 text-[12px] whitespace-nowrap transition-colors duration-300', value === o.v ? 'font-semibold text-fg' : 'text-muted hover:text-fg')}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function SessionPage() {
  const sessionId = useApp((s) => s.activeSessionId);
  const rightOpen = useApp((s) => s.rightOpen);
  const setRight = useApp((s) => s.setRight);
  const navigate = useApp((s) => s.navigate);
  const projects = useApp((s) => s.projects);
  const data = useSessions((s) => (sessionId ? s.data[sessionId] : undefined));
  const load = useSessions((s) => s.load);
  const [runningTests, setRunningTests] = useState(false);
  const [view, setView] = useState<View>('timeline');
  const agentCount = useMemo(() => (data?.items ?? []).filter(isAgentTraffic).length, [data?.items]);

  useEffect(() => {
    if (sessionId) void load(sessionId);
  }, [sessionId, load]);

  if (!sessionId) {
    return (
      <EmptyState title="No session selected" action={<Button variant="primary" onClick={() => useApp.getState().setNewSessionOpen(true)}>New session</Button>}>
        Pick a session from the sidebar or start a new one.
      </EmptyState>
    );
  }
  if (!data) return <div className="flex flex-1 items-center justify-center"><Spinner /></div>;
  const { session, participants } = data.detail;
  const project = projects.find((p) => p.id === session.projectId);
  const primary = participants.find((p) => p.id === session.primaryParticipantId);

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-5">
          <StatusDot status={session.status} />
          <div className="min-w-0">
            <div className="truncate text-[14px] font-semibold">{session.title}</div>
            <div className="truncate text-[11.5px] text-muted">
              {project?.name} · primary {primary?.displayName} · {participants.length} participant{participants.length === 1 ? '' : 's'}
            </div>
          </div>
          <Badge tone="info">{MODE_INFO[session.mode]?.label ?? session.mode}</Badge>
          {session.status !== 'idle' && <Badge tone={session.status === 'error' ? 'danger' : session.status === 'running' ? 'accent' : 'warn'}>{session.status.replace('_', ' ')}</Badge>}
          <div className="ml-auto flex items-center gap-1">
            {participants.length > 1 && <ViewSwitch value={view} onChange={setView} agentCount={agentCount} />}
            <ExportMenu sessionId={session.id} />
            <Button
              size="sm"
              variant="ghost"
              icon={<FlaskConical className="size-3.5" />}
              loading={runningTests}
              onClick={async () => {
                setRunningTests(true);
                const r = await act(() => rpc('tests.run', { sessionId: session.id }));
                setRunningTests(false);
                if (r) useApp.getState().notify(r.passed ? 'success' : 'error', r.passed ? 'Tests passed' : 'Tests failed — see the timeline');
              }}
            >
              Run tests
            </Button>
            {project?.isGitRepo && (
              <Button size="sm" variant="ghost" icon={<GitBranch className="size-3.5" />} onClick={() => navigate('review')}>
                Changes
              </Button>
            )}
            <IconButton
              label="Delete session"
              onClick={async () => {
                const ok = await window.alien.confirm({ title: 'Delete session', message: `Delete “${session.title}”?`, detail: 'Its history is removed from Murmuration. Files in the project are not touched.', confirmLabel: 'Delete', danger: true });
                if (ok) await act(() => rpc('sessions.delete', { sessionId: session.id }), 'Session deleted');
              }}
            >
              <Trash2 className="size-4" />
            </IconButton>
            <IconButton label={rightOpen ? 'Hide details' : 'Show details'} onClick={() => setRight(!rightOpen)}>
              {rightOpen ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
            </IconButton>
          </div>
        </div>
        <WorkflowBanner session={session} />
        <Timeline key={`${session.id}:${view}`} sessionId={session.id} view={view} />
        <Composer session={session} participants={participants} />
      </div>
      {rightOpen && (
        <aside className="w-[320px] shrink-0 border-l border-border bg-bg-sunken/40">
          <SessionSidebar data={data} />
        </aside>
      )}
    </div>
  );
}
