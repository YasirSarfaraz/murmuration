import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  FileDiff,
  FilePen,
  FileSearch,
  FlaskConical,
  Globe,
  Info,
  ListChecks,
  Loader2,
  Network,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Terminal as TerminalIcon,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { ApprovalDecision, Participant, TimelineItem, ToolKind } from '@alien/shared';
import { Markdown } from '../../components/Markdown';
import { AgentAvatar, AgentChip, colorFor, nameFor } from '../../components/identity';
import { Badge, Button, Modal } from '../../components/ui';
import { clock, cn, duration, MESSAGE_TYPE_LABEL } from '../../lib/format';
import { rpc } from '../../lib/rpc';
import { act, useApp } from '../../store/app';

export interface RowProps {
  item: TimelineItem;
  participants: Participant[];
  stream?: string;
  showHeader: boolean;
}

function Header({ actor, participants, time, extra }: { actor: string; participants: Participant[]; time: string; extra?: ReactNode }) {
  return (
    <div className="mb-1 flex items-center gap-2">
      <AgentAvatar actor={actor} participants={participants} size={22} />
      <span className={cn('text-[13px] font-semibold', actor !== 'user' && 'agent-ink')} style={actor === 'user' ? undefined : ({ '--agent': colorFor(actor, participants) } as CSSProperties)}>
        {nameFor(actor, participants)}
      </span>
      {extra}
      <span className="text-[11px] text-faint">{clock(time)}</span>
    </div>
  );
}

function Indent({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('pl-[30px]', className)}>{children}</div>;
}

function Collapsible({ text, lines = 14 }: { text: string; lines?: number }) {
  const [open, setOpen] = useState(false);
  const long = text.split('\n').length > lines || text.length > 1600;
  return (
    <div>
      <div className={cn(!open && long && 'max-h-[260px] overflow-hidden [mask-image:linear-gradient(to_bottom,black_75%,transparent)]')}>
        <Markdown text={text} />
      </div>
      {long && (
        <button className="mt-1 text-[12px] font-medium text-info hover:underline" onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show full message'}
        </button>
      )}
    </div>
  );
}

/** Thumbnails of images the user attached; loaded from the engine on demand (the renderer cannot read files). */
function MessageImages({ sessionId, ids }: { sessionId: string; ids: string[] }) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [open, setOpen] = useState<string>();
  useEffect(() => {
    let alive = true;
    for (const id of ids) {
      void rpc('attachments.read', { sessionId, artifactId: id })
        .then((r) => alive && setUrls((prev) => ({ ...prev, [id]: r.dataUrl })))
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [sessionId, ids.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="mt-1.5 flex flex-wrap gap-2">
      {ids.map((id) =>
        urls[id] ? (
          <button key={id} onClick={() => setOpen(id)} className="overflow-hidden rounded-[10px] border border-border transition-transform duration-[160ms] ease-[var(--ease-out)] active:scale-[0.97]" aria-label="Open image">
            <img src={urls[id]} alt="Attached image" className="h-20 w-auto max-w-[180px] object-cover" />
          </button>
        ) : (
          <div key={id} className="skeleton h-20 w-28" role="status" aria-label="Loading image" />
        ),
      )}
      <Modal open={Boolean(open)} onOpenChange={(o) => !o && setOpen(undefined)} title="Attached image" width="max-w-4xl">
        {open && urls[open] && <img src={urls[open]} alt="Attached image, full size" className="mx-auto max-h-[70vh] rounded-[12px]" />}
      </Modal>
    </div>
  );
}

export function MessageRow({ item, participants }: RowProps) {
  if (item.data.kind !== 'message') return null;
  const m = item.data.message;
  if (m.from === 'user') {
    return (
      <div className="py-2">
        <Header actor="user" participants={participants} time={m.createdAt} extra={m.to !== 'user' ? <span className="text-[11.5px] text-faint">→ {nameFor(m.to, participants)}</span> : null} />
        <Indent>
          <div className="selectable rounded-xl border border-accent/20 bg-accent-soft/60 px-3.5 py-2.5">
            <Collapsible text={m.content} />
          </div>
          {m.files.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {m.files.map((f) => (
                <Badge key={f.path}>{f.path}</Badge>
              ))}
            </div>
          )}
          {m.artifacts.some((a) => a.kind === 'image') && <MessageImages sessionId={m.sessionId} ids={m.artifacts.filter((a) => a.kind === 'image').map((a) => a.id)} />}
        </Indent>
      </div>
    );
  }
  const from = colorFor(m.from, participants);
  const to = m.to === 'user' || m.to === 'broadcast' ? '#94a3b8' : colorFor(m.to, participants);
  const failed = m.type === 'error' || m.type === 'cancellation';
  return (
    <div className="py-1.5 pl-[30px]">
      <div
        className={cn('overflow-hidden rounded-[14px] border bg-panel shadow-[var(--shadow-card)]', failed ? 'border-danger/40' : 'border-border')}
      >
        <div className="flex items-center gap-2 border-b border-border bg-panel-2/60 px-3 py-1.5" style={{ backgroundImage: `linear-gradient(90deg, ${from}14, ${to}10)` }}>
          <Network className="size-3.5 text-faint" />
          <AgentChip actor={m.from} participants={participants} className="text-[12.5px]" />
          <ArrowRight className="size-3 text-faint" />
          <AgentChip actor={m.to} participants={participants} className="text-[12.5px]" />
          <Badge tone={failed ? 'danger' : m.type === 'disagreement' ? 'warn' : m.type === 'review_feedback' ? 'info' : 'neutral'}>{MESSAGE_TYPE_LABEL[m.type] ?? m.type}</Badge>
          <span className="ml-auto text-[11px] text-faint">{clock(m.createdAt)}</span>
        </div>
        <div className="selectable px-3.5 py-2.5 text-[13px]">
          {m.summary && m.type !== 'consultation' && m.type !== 'delegation' && m.type !== 'review_request' ? (
            <div>
              <div className="mb-1 text-[12px] font-medium text-muted">Summary</div>
              <Markdown text={m.summary} />
              <details className="mt-2">
                <summary className="cursor-pointer text-[12px] text-info">Full response</summary>
                <div className="mt-2">
                  <Markdown text={m.content} />
                </div>
              </details>
            </div>
          ) : (
            <Collapsible text={m.content} />
          )}
          {m.files.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {m.files.map((f) => (
                <Badge key={`${f.path}:${f.startLine ?? ''}`}>
                  {f.path}
                  {f.startLine ? `:${f.startLine}` : ''}
                </Badge>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function AgentOutputRow({ item, participants, stream, showHeader }: RowProps) {
  if (item.data.kind !== 'agent_output') return null;
  const streaming = item.data.streaming;
  const text = streaming ? (stream ?? item.data.text) : item.data.text;
  const recipient = item.data.recipient;
  if (!text && !streaming) return null;
  return (
    <div className={cn(showHeader ? 'pt-2.5 pb-1' : 'py-1')}>
      {showHeader && (
        <Header
          actor={item.actor}
          participants={participants}
          time={item.createdAt}
          extra={recipient ? <span className="text-[11.5px] text-faint">answering {nameFor(recipient, participants)}</span> : undefined}
        />
      )}
      <Indent>
        <div className={cn('selectable', recipient && 'rounded-lg border border-dashed border-border px-3 py-2')}>
          {text ? <AgentText text={text} streaming={streaming} /> : <span className="streaming-caret text-faint" />}
        </div>
      </Indent>
    </div>
  );
}

/** Agent text with the hand-off `<SUMMARY>` convention rendered as a callout instead of raw tags. */
function AgentText({ text, streaming }: { text: string; streaming?: boolean }) {
  const match = /<SUMMARY>([\s\S]*?)(<\/SUMMARY>|$)/i.exec(text);
  if (!match) return <Markdown text={text} streaming={streaming} />;
  const body = text.replace(match[0], '').trim();
  return (
    <div className="space-y-2">
      {body && <Markdown text={body} />}
      <div className="rounded-[12px] border border-accent/25 bg-accent-soft/50 px-3 py-2">
        <div className="mb-0.5 flex items-center gap-1.5 text-[12px] font-semibold text-accent">
          <ListChecks className="size-3.5" /> Summary
        </div>
        <Markdown text={match[1]!.trim()} streaming={streaming} />
      </div>
    </div>
  );
}

export function ReasoningRow({ item, stream }: RowProps) {
  const [open, setOpen] = useState(false);
  if (item.data.kind !== 'reasoning') return null;
  const text = item.data.streaming ? (stream ?? item.data.text) : item.data.text;
  if (!text) return null;
  return (
    <Indent className="py-0.5">
      <button className="flex items-center gap-1.5 text-[12px] text-faint hover:text-muted" onClick={() => setOpen(!open)}>
        <Brain className="size-3.5" />
        {item.data.streaming ? 'Thinking…' : 'Reasoning'}
        {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
      </button>
      {open && <div className="selectable mt-1 rounded-[10px] border border-border bg-panel-2/60 px-3 py-2 text-[12.5px] text-muted">{text}</div>}
    </Indent>
  );
}

const TOOL_ICON: Record<ToolKind, typeof Wrench> = {
  read: FileSearch,
  edit: FilePen,
  execute: TerminalIcon,
  search: Search,
  fetch: Globe,
  mcp: Network,
  agent: Bot,
  think: ListChecks,
  other: Wrench,
};

export function ToolRow({ item }: RowProps) {
  const [open, setOpen] = useState(false);
  if (item.data.kind !== 'tool') return null;
  const d = item.data;
  const Icon = TOOL_ICON[d.toolKind] ?? Wrench;
  // mcp__alien__ / alien/: the tool server's name before the app was renamed (older timelines).
  const collab = ['mcp__murmur__', 'mcp__alien__', 'murmur/', 'alien/'].some((p) => d.toolName.startsWith(p));
  const statusIcon =
    d.status === 'running' ? (
      <Loader2 className="size-3.5 animate-spin text-info" />
    ) : d.status === 'completed' ? (
      <Check className="size-3.5 text-success" />
    ) : d.status === 'denied' ? (
      <ShieldX className="size-3.5 text-warn" />
    ) : (
      <XCircle className="size-3.5 text-danger" />
    );
  const hasDetail = Boolean(d.input || d.output);
  return (
    <Indent className="py-[3px]">
      <div className={cn('rounded-lg border', collab ? 'border-accent/25 bg-accent-soft/40' : 'border-transparent hover:border-border hover:bg-panel')}>
        <button className="flex w-full min-w-0 items-center gap-2 px-2 py-1 text-left" onClick={() => hasDetail && setOpen(!open)}>
          <Icon className={cn('size-3.5 shrink-0', collab ? 'text-accent' : 'text-faint')} />
          <span className={cn('min-w-0 flex-1 truncate font-mono text-[12px]', collab ? 'text-fg' : 'text-muted')}>{d.title}</span>
          {statusIcon}
          {hasDetail && (open ? <ChevronDown className="size-3 text-faint" /> : <ChevronRight className="size-3 text-faint" />)}
        </button>
        {open && (
          <div className="space-y-2 border-t border-border px-2.5 py-2">
            {d.input && (
              <div>
                <div className="mb-1 text-[11px] font-medium text-faint uppercase">Input</div>
                <pre className="selectable max-h-48 overflow-auto rounded-md bg-bg-sunken p-2 font-mono text-[11.5px] whitespace-pre-wrap text-muted">{d.input}</pre>
              </div>
            )}
            {d.output && (
              <div>
                <div className="mb-1 text-[11px] font-medium text-faint uppercase">Output</div>
                <pre className="selectable max-h-72 overflow-auto rounded-md bg-bg-sunken p-2 font-mono text-[11.5px] whitespace-pre-wrap text-muted">{d.output}</pre>
              </div>
            )}
          </div>
        )}
      </div>
    </Indent>
  );
}

export function ApprovalCard({ item, participants }: RowProps) {
  const [busy, setBusy] = useState<ApprovalDecision | undefined>();
  if (item.data.kind !== 'approval') return null;
  const a = item.data.approval;
  const pending = a.status === 'pending';
  const tone = a.risk === 'high' ? 'danger' : a.risk === 'medium' ? 'warn' : 'info';
  const respond = async (decision: ApprovalDecision) => {
    setBusy(decision);
    await act(() => rpc('approvals.respond', { approvalId: a.id, decision }));
    setBusy(undefined);
  };
  return (
    <Indent className="py-1.5">
      <div className={cn('rounded-[14px] border bg-panel shadow-[var(--shadow-card)]', pending && 'pop-in', pending ? (a.risk === 'high' ? 'border-danger/50' : 'border-warn/50') : 'border-border')}>
        <div className="flex items-center gap-2 px-3 py-2">
          {pending ? <ShieldAlert className={cn('size-4', a.risk === 'high' ? 'text-danger' : 'text-warn')} /> : a.status === 'approved' ? <ShieldCheck className="size-4 text-success" /> : <ShieldX className="size-4 text-faint" />}
          <span className="text-[13px] font-semibold">{pending ? 'Approval needed' : a.status === 'approved' ? 'Approved' : a.status === 'expired' ? 'Expired' : 'Denied'}</span>
          <AgentChip actor={a.participantId} participants={participants} className="text-[12px]" />
          <Badge tone={tone}>{a.risk} risk</Badge>
          <Badge>{a.kind.replace('_', ' ')}</Badge>
        </div>
        <div className="selectable space-y-1.5 px-3 pb-2.5 text-[12.5px]">
          <div className="font-medium">{a.title}</div>
          {a.reason && <div className="text-muted">Why: {a.reason}</div>}
          {a.command && <pre className="max-h-40 overflow-auto rounded-md bg-bg-sunken p-2 font-mono text-[12px] whitespace-pre-wrap">{a.command}</pre>}
          {a.details && a.details !== a.command && <pre className="max-h-40 overflow-auto rounded-md bg-bg-sunken p-2 font-mono text-[11.5px] whitespace-pre-wrap text-muted">{a.details}</pre>}
          {a.paths.length > 0 && <div className="text-faint">Paths: {a.paths.join(', ')}</div>}
        </div>
        {pending && (
          <div className="flex items-center gap-2 border-t border-border px-3 py-2">
            <Button variant="primary" size="sm" loading={busy === 'allow_once'} onClick={() => void respond('allow_once')}>
              Allow once
            </Button>
            {a.options.includes('allow_session') && (
              <Button variant="subtle" size="sm" loading={busy === 'allow_session'} onClick={() => void respond('allow_session')}>
                Allow for this session
              </Button>
            )}
            <Button variant="danger" size="sm" loading={busy === 'deny'} onClick={() => void respond('deny')}>
              Deny
            </Button>
          </div>
        )}
      </div>
    </Indent>
  );
}

const TASK_LABEL: Record<string, string> = {
  delegation: 'Delegated task',
  consultation: 'Consultation',
  question: 'Question',
  review: 'Review',
  workflow_step: 'Workflow step',
  user_turn: 'Request',
};

export function TaskRow({ item, participants }: RowProps) {
  if (item.data.kind !== 'task') return null;
  const t = item.data.task;
  const tone = t.status === 'completed' ? 'success' : t.status === 'running' ? 'info' : t.status === 'queued' ? 'neutral' : t.status === 'cancelled' ? 'neutral' : 'danger';
  return (
    <Indent className="py-1">
      <div className="flex items-center gap-2 rounded-lg border border-border bg-panel px-3 py-1.5 text-[12.5px]">
        {t.status === 'running' ? <Loader2 className="size-3.5 animate-spin text-info" /> : t.status === 'completed' ? <Check className="size-3.5 text-success" /> : t.status === 'queued' ? <CircleDashed className="size-3.5 text-faint" /> : <XCircle className="size-3.5 text-danger" />}
        <span className="font-medium text-muted">{TASK_LABEL[t.kind] ?? t.kind}</span>
        <AgentChip actor={t.requester} participants={participants} />
        <ArrowRight className="size-3 text-faint" />
        <AgentChip actor={t.assignee} participants={participants} />
        <span className="min-w-0 flex-1 truncate text-muted">{t.title}</span>
        {t.writeAccess && <Badge tone="warn">writes</Badge>}
        <Badge tone={tone}>{t.status.replace('_', ' ')}</Badge>
        <span className="text-[11px] text-faint">{duration(t.startedAt ?? t.createdAt, t.completedAt)}</span>
      </div>
    </Indent>
  );
}

export function StatusRow({ item }: RowProps) {
  if (item.data.kind !== 'status') return null;
  const d = item.data;
  const Icon = d.level === 'error' ? XCircle : d.level === 'warning' ? AlertTriangle : Info;
  return (
    <div className="flex items-start justify-center gap-1.5 px-8 py-1.5 text-center text-[12px]">
      <Icon className={cn('mt-0.5 size-3.5 shrink-0', d.level === 'error' ? 'text-danger' : d.level === 'warning' ? 'text-warn' : 'text-faint')} />
      <span className={cn('selectable', d.level === 'error' ? 'text-danger' : 'text-muted')}>{d.text}</span>
    </div>
  );
}

export function PlanRow({ item }: RowProps) {
  if (item.data.kind !== 'plan') return null;
  return (
    <Indent className="py-1">
      <div className="rounded-lg border border-border bg-panel px-3 py-2">
        <div className="mb-1 flex items-center gap-1.5 text-[12px] font-medium text-muted">
          <ListChecks className="size-3.5" /> Plan
        </div>
        <ul className="space-y-0.5 text-[12.5px]">
          {item.data.entries.map((e, i) => (
            <li key={i} className="flex items-start gap-2">
              {e.status === 'completed' ? <Check className="mt-0.5 size-3.5 text-success" /> : e.status === 'in_progress' ? <Loader2 className="mt-0.5 size-3.5 animate-spin text-info" /> : <CircleDashed className="mt-0.5 size-3.5 text-faint" />}
              <span className={cn(e.status === 'completed' && 'text-faint line-through')}>{e.content}</span>
            </li>
          ))}
        </ul>
      </div>
    </Indent>
  );
}

export function TestRow({ item }: RowProps) {
  const [open, setOpen] = useState(false);
  if (item.data.kind !== 'test') return null;
  const d = item.data;
  return (
    <Indent className="py-1.5">
      <div className={cn('rounded-xl border bg-panel', d.passed ? 'border-success/30' : 'border-danger/40')}>
        <button className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setOpen(!open)}>
          <FlaskConical className={cn('size-4', d.passed ? 'text-success' : 'text-danger')} />
          <span className="text-[13px] font-semibold">{d.passed ? 'Tests passed' : 'Tests failed'}</span>
          <code className="font-mono text-[12px] text-muted">{d.command}</code>
          <span className="ml-auto text-[11px] text-faint">
            exit {d.exitCode ?? '—'} · {Math.round(d.durationMs / 100) / 10}s
          </span>
          {open ? <ChevronDown className="size-3.5 text-faint" /> : <ChevronRight className="size-3.5 text-faint" />}
        </button>
        {open && <pre className="selectable max-h-96 overflow-auto border-t border-border bg-bg-sunken p-3 font-mono text-[11.5px] whitespace-pre-wrap text-muted">{d.output}</pre>}
      </div>
    </Indent>
  );
}

export function DiffRow({ item, participants }: RowProps) {
  const navigate = useApp((s) => s.navigate);
  if (item.data.kind !== 'diff') return null;
  const d = item.data;
  const add = d.files.reduce((n, f) => n + f.additions, 0);
  const del = d.files.reduce((n, f) => n + f.deletions, 0);
  return (
    <Indent className="py-1.5">
      <div className="rounded-xl border border-border bg-panel">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <FileDiff className="size-4 text-info" />
          <span className="text-[13px] font-semibold">Changes by {nameFor(item.actor, participants)}</span>
          <span className="text-[12px] text-muted">{d.title}</span>
          <span className="ml-auto font-mono text-[12px]">
            <span className="text-success">+{add}</span> <span className="text-danger">−{del}</span>
          </span>
          <Button size="xs" variant="ghost" onClick={() => navigate('review')}>
            Review
          </Button>
        </div>
        <ul className="max-h-48 overflow-auto px-3 py-1.5 font-mono text-[12px]">
          {d.files.map((f) => (
            <li key={f.path} className="flex justify-between gap-3 py-0.5">
              <span className="truncate text-muted">{f.path}</span>
              <span>
                <span className="text-success">+{f.additions}</span> <span className="text-danger">−{f.deletions}</span>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Indent>
  );
}

export function TimelineRow(props: RowProps) {
  switch (props.item.data.kind) {
    case 'message':
      return <MessageRow {...props} />;
    case 'agent_output':
      return <AgentOutputRow {...props} />;
    case 'reasoning':
      return <ReasoningRow {...props} />;
    case 'tool':
      return <ToolRow {...props} />;
    case 'approval':
      return <ApprovalCard {...props} />;
    case 'task':
      return <TaskRow {...props} />;
    case 'status':
      return <StatusRow {...props} />;
    case 'plan':
      return <PlanRow {...props} />;
    case 'test':
      return <TestRow {...props} />;
    case 'diff':
      return <DiffRow {...props} />;
    default:
      return null;
  }
}
