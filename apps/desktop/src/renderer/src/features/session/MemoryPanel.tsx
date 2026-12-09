import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Pin, PinOff, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import type { MemoryEntry, Session } from '@alien/shared';
import { Markdown } from '../../components/Markdown';
import { Badge, Button, Field, IconButton, Input, Select, Textarea } from '../../components/ui';
import { cn, timeAgo } from '../../lib/format';
import { rpc } from '../../lib/rpc';
import { act } from '../../store/app';

const KINDS: { value: string; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'decision', label: 'Decisions' },
  { value: 'convention', label: 'Conventions' },
  { value: 'finding', label: 'Findings' },
  { value: 'test_result', label: 'Tests' },
  { value: 'note', label: 'Notes' },
];

const KIND_LABEL: Record<string, string> = { test_result: 'test result', summary: 'digest' };

/**
 * Shared memory for this session's project: the rolling session digest, searchable entries agents and people wrote,
 * pinning (pinned entries rank first for agents too), and where each entry was used in a hand-off.
 */
export function MemoryPanel({ session }: { session: Session }) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [entries, setEntries] = useState<MemoryEntry[]>();
  const [digest, setDigest] = useState<MemoryEntry | null>();
  const [digestOpen, setDigestOpen] = useState(false);
  const [open, setOpen] = useState<string>();
  const [usedBy, setUsedBy] = useState<Record<string, number>>({});
  const [adding, setAdding] = useState(false);
  const [version, setVersion] = useState(0);
  const [summary, setSummary] = useState<MemoryEntry>();
  const [summarizing, setSummarizing] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      void rpc('memory.list', { projectId: session.projectId, sessionId: session.id, query: query.trim() || undefined, kind: kind || undefined, limit: 200 })
        .then((list) => {
          setSummary(list.find((m) => m.id === `summary:${session.id}`));
          setEntries(list.filter((m) => !m.id.startsWith('digest:') && !m.id.startsWith('summary:')));
        })
        .catch(() => setEntries([]));
    }, 180);
    return () => clearTimeout(t);
  }, [session.projectId, session.id, query, kind, version]);

  useEffect(() => {
    void rpc('memory.digest', { sessionId: session.id })
      .then((r) => setDigest(r.memory))
      .catch(() => setDigest(null));
  }, [session.id, session.updatedAt, version]);

  const expand = (id: string) => {
    const next = open === id ? undefined : id;
    setOpen(next);
    if (next && usedBy[next] === undefined) {
      void rpc('memory.get', { memoryId: next })
        .then((r) => setUsedBy((prev) => ({ ...prev, [next]: r.usedBy.length })))
        .catch(() => undefined);
    }
  };

  // One read-only turn of the session's lead agent, on the user's subscription, only when they press the button.
  const summarize = async () => {
    setSummarizing(true);
    const res = await act(() => rpc('memory.summarize', { sessionId: session.id }), 'Summary saved — helpers receive it in their hand-offs');
    setSummarizing(false);
    if (res) {
      setSummary(res.memory);
      setVersion((v) => v + 1);
    }
  };

  const togglePin = async (m: MemoryEntry) => {
    const updated = await act(() => rpc('memory.pin', { memoryId: m.id, pinned: !m.pinned }));
    if (updated) setVersion((v) => v + 1);
  };

  const remove = async (m: MemoryEntry) => {
    const ok = await window.alien.confirm({ title: 'Delete this memory?', message: `“${m.title}”`, detail: 'Agents will no longer find it. This cannot be undone.', confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    const res = await act(() => rpc('memory.delete', { memoryId: m.id }), 'Memory deleted');
    if (res) setVersion((v) => v + 1);
  };

  return (
    <div className="space-y-3">
      {digest && (
        <section className="rounded-[14px] border border-accent/20 bg-accent-soft/40 px-3 py-2.5" aria-label="Session digest">
          <button className="flex w-full items-center gap-1.5 text-left" onClick={() => setDigestOpen(!digestOpen)} aria-expanded={digestOpen}>
            {digestOpen ? <ChevronDown className="size-3.5 text-accent" /> : <ChevronRight className="size-3.5 text-accent" />}
            <span className="text-[12.5px] font-semibold text-accent">Session digest</span>
            <span className="ml-auto text-[11px] text-faint">{timeAgo(digest.updatedAt)}</span>
          </button>
          <p className="mt-1 text-[11.5px] leading-relaxed text-muted">What helpers receive about this session in their hand-offs: finished work, tests, branches and decisions.</p>
          {digestOpen && <pre className="selectable mt-2 max-h-[280px] overflow-auto rounded-[10px] bg-panel px-2.5 py-2 font-sans text-[11.5px] leading-relaxed whitespace-pre-wrap text-fg">{digest.content}</pre>}
          <div className="mt-2 border-t border-accent/15 pt-2">
            {summary ? (
              <div aria-label="Agent summary">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                  {summary.title}
                  <span className="ml-auto text-[11px] font-normal text-faint">{timeAgo(summary.updatedAt)}</span>
                </div>
                <div className="selectable mt-1 max-h-[220px] overflow-auto text-[12px] leading-relaxed">
                  <Markdown text={summary.content} />
                </div>
              </div>
            ) : (
              <p className="text-[11.5px] leading-relaxed text-muted">For long sessions, the lead agent can write a summary that helpers receive before the digest. Uses one turn of its subscription.</p>
            )}
            <Button size="xs" variant="subtle" className="mt-2" loading={summarizing} onClick={() => void summarize()}>
              {summary ? 'Update summary' : 'Ask the lead to summarize'}
            </Button>
          </div>
        </section>
      )}

      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
        <Input aria-label="Search memory" className="pl-8" placeholder="Search memory" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by kind">
        {KINDS.map((k) => (
          <button
            key={k.value}
            onClick={() => setKind(k.value)}
            aria-pressed={kind === k.value}
            className={cn('h-6 rounded-full border px-2.5 text-[11.5px] transition-colors duration-150', kind === k.value ? 'border-accent/30 bg-accent-soft text-accent' : 'border-border text-muted hover:text-fg')}
          >
            {k.label}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-0.5">
          <IconButton label="Refresh" onClick={() => setVersion((v) => v + 1)}>
            <RefreshCw className="size-3.5" />
          </IconButton>
          <IconButton label="Add a note" onClick={() => setAdding((v) => !v)} active={adding}>
            <Plus className="size-4" />
          </IconButton>
        </div>
      </div>

      {adding && <AddMemory session={session} onDone={() => { setAdding(false); setVersion((v) => v + 1); }} />}

      {!entries ? (
        <div className="space-y-2" role="status" aria-label="Loading memory">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton h-12" />
          ))}
        </div>
      ) : entries.length === 0 ? (
        <p className="rounded-[12px] border border-dashed border-border px-3 py-3 text-[12px] text-muted">
          {query || kind ? 'Nothing matches.' : 'No memories yet. Agents save decisions, conventions and findings with memory_write; test results are added automatically. You can add notes too.'}
        </p>
      ) : (
        <ul className="space-y-1.5">
          {entries.map((m) => (
            <li key={m.id} className="rounded-[12px] border border-border bg-panel">
              <div className="flex items-start gap-1.5 px-2.5 py-2">
                <button className="min-w-0 flex-1 text-left" onClick={() => expand(m.id)} aria-expanded={open === m.id}>
                  <div className="flex items-center gap-1.5">
                    {m.pinned && <Pin className="size-3 shrink-0 text-accent" aria-label="Pinned" />}
                    <span className="truncate text-[12.5px] font-medium">{m.title}</span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] text-faint">
                    <Badge>{KIND_LABEL[m.kind] ?? m.kind}</Badge>
                    <span>{m.scope}</span>
                    <span>·</span>
                    <span>{m.source === 'user' ? 'you' : m.source}</span>
                    <span>·</span>
                    <span>{timeAgo(m.updatedAt)}</span>
                  </div>
                </button>
                <IconButton label={m.pinned ? 'Unpin' : 'Pin (ranks first for agents)'} onClick={() => void togglePin(m)}>
                  {m.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                </IconButton>
                <IconButton label="Delete memory" onClick={() => void remove(m)}>
                  <Trash2 className="size-3.5" />
                </IconButton>
              </div>
              {open === m.id && (
                <div className="border-t border-border px-2.5 py-2 text-[12px]">
                  <Markdown text={m.content} />
                  <div className="mt-1.5 text-[11px] text-faint">{usedBy[m.id] === undefined ? 'Checking where it was used…' : usedBy[m.id] === 0 ? 'Not used in a hand-off yet.' : `Included in ${usedBy[m.id]} hand-off${usedBy[m.id] === 1 ? '' : 's'}.`}</div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AddMemory({ session, onDone }: { session: Session; onDone: () => void }) {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [kind, setKind] = useState<'note' | 'decision' | 'convention' | 'finding'>('note');
  const [scope, setScope] = useState<'project' | 'session'>('project');
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    const res = await act(
      () =>
        rpc('memory.write', {
          projectId: session.projectId,
          scope,
          scopeId: scope === 'project' ? session.projectId : session.id,
          kind,
          title: title.trim(),
          content: content.trim(),
        }),
      'Saved to memory',
    );
    setSaving(false);
    if (res) onDone();
  };
  return (
    <form
      className="enter-pop space-y-2 rounded-[12px] border border-border bg-panel p-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim() && content.trim()) void save();
      }}
    >
      <Field label="Title">
        <Input autoFocus value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} placeholder="Use pnpm, not npm" />
      </Field>
      <Field label="Details">
        <Textarea rows={3} value={content} onChange={(e) => setContent(e.target.value)} placeholder="What agents should know, and why." />
      </Field>
      <div className="flex items-center gap-2">
        <Select aria-label="Kind" className="h-7 text-[12px]" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="note">Note</option>
          <option value="decision">Decision</option>
          <option value="convention">Convention</option>
          <option value="finding">Finding</option>
        </Select>
        <Select aria-label="Scope" className="h-7 text-[12px]" value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
          <option value="project">Whole project</option>
          <option value="session">This session</option>
        </Select>
        <Button size="sm" variant="primary" type="submit" className="ml-auto" loading={saving} disabled={!title.trim() || !content.trim()}>
          Save
        </Button>
      </div>
    </form>
  );
}
