import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Bookmark, GitBranch, GitMerge, History, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import type { CheckpointInfo, GitLogEntry, GitStatus, WorktreeInfo } from '@alien/shared';
import { Badge, Button, Card, EmptyState, Input, Select, Spinner, Tabs } from '../components/ui';
import { cn, timeAgo } from '../lib/format';
import { rpc } from '../lib/rpc';
import { act, useApp } from '../store/app';

const LINE_PX = 19;
const VIRTUAL_FROM = 400;

function lineClass(l: string) {
  return cn('px-3 whitespace-pre', l.startsWith('+') && 'bg-success-soft text-success', l.startsWith('-') && 'bg-danger-soft text-danger', l.startsWith('@@') && 'bg-info-soft text-info');
}

/** A file's lines; long files render only the visible lines (any size stays smooth, every line stays reachable). */
function FileLines({ lines }: { lines: string[] }) {
  const ref = useRef<HTMLPreElement>(null);
  const big = lines.length > VIRTUAL_FROM;
  const virtualizer = useVirtualizer({ count: big ? lines.length : 0, getScrollElement: () => ref.current, estimateSize: () => LINE_PX, overscan: 30 });
  if (!big) {
    return (
      <pre className="selectable max-h-[480px] overflow-auto bg-bg-sunken py-1 font-mono text-[12px] leading-[19px]">
        {lines.map((l, i) => (
          <div key={i} className={lineClass(l)}>
            {l || ' '}
          </div>
        ))}
      </pre>
    );
  }
  return (
    <pre ref={ref} className="selectable h-[480px] overflow-auto bg-bg-sunken font-mono text-[12px] leading-[19px]" tabIndex={0} aria-label={`${lines.length} lines`}>
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative', minWidth: 'max-content' }}>
        {virtualizer.getVirtualItems().map((v) => (
          <div key={v.index} className={lineClass(lines[v.index]!)} style={{ position: 'absolute', top: 0, left: 0, right: 0, height: LINE_PX, transform: `translateY(${v.start}px)` }}>
            {lines[v.index] || ' '}
          </div>
        ))}
      </div>
    </pre>
  );
}

/** Unified diff renderer: per-file sections with colored added/removed lines. */
export function DiffView({ patch, truncated }: { patch: string; truncated?: boolean }) {
  const files = useMemo(() => {
    const out: { name: string; lines: string[] }[] = [];
    for (const line of patch.split('\n')) {
      if (line.startsWith('diff --git')) {
        const m = / b\/(.+)$/.exec(line);
        out.push({ name: m?.[1] ?? line, lines: [] });
      } else if (out.length) out[out.length - 1]!.lines.push(line);
    }
    return out;
  }, [patch]);
  if (!patch.trim()) return <EmptyState title="No changes">The working tree matches the last commit.</EmptyState>;
  return (
    <div className="space-y-3">
      {truncated && (
        <div className="rounded-xl border border-warn/30 bg-warn-soft px-3 py-2 text-[12.5px]" role="status">
          This diff is larger than 32 MB, so only its first 32 MB are shown. Use git or your editor for the rest.
        </div>
      )}
      {files.map((f) => {
        const add = f.lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
        const del = f.lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
        return (
          <div key={f.name} className="overflow-hidden rounded-xl border border-border">
            <div className="flex items-center justify-between border-b border-border bg-panel-2 px-3 py-1.5 font-mono text-[12px]">
              <span className="truncate">{f.name}</span>
              <span>
                <span className="text-success">+{add}</span> <span className="text-danger">−{del}</span>
              </span>
            </div>
            <FileLines lines={f.lines.filter((l) => !l.startsWith('index ') && !l.startsWith('--- ') && !l.startsWith('+++ '))} />
          </div>
        );
      })}
    </div>
  );
}

export function ReviewPage() {
  const projects = useApp((s) => s.projects);
  const activeProjectId = useApp((s) => s.activeProjectId);
  const worktreeEvents = useApp((s) => s.worktrees);
  const [projectId, setProjectId] = useState(activeProjectId ?? projects[0]?.id ?? '');
  const [tab, setTab] = useState('changes');
  const [status, setStatus] = useState<GitStatus>();
  const [patch, setPatch] = useState<string>();
  const [patchCut, setPatchCut] = useState(false);
  const [wtCut, setWtCut] = useState(false);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [selectedWt, setSelectedWt] = useState<string>();
  const [wtPatch, setWtPatch] = useState<string>();
  const [log, setLog] = useState<GitLogEntry[]>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  const [cpName, setCpName] = useState('');
  const [loading, setLoading] = useState(false);
  const project = projects.find((p) => p.id === projectId);

  const reload = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    const [st, diff, wts, lg, cps] = await Promise.all([
      act(() => rpc('git.status', { projectId })),
      act(() => rpc('git.diff', { projectId })),
      act(() => rpc('git.worktrees', { projectId })),
      act(() => rpc('git.log', { projectId, limit: 60 })),
      act(() => rpc('git.checkpoints', { projectId })),
    ]);
    setStatus(st);
    setPatch(diff?.patch ?? '');
    setPatchCut(Boolean(diff?.truncated));
    setWorktrees(wts ?? []);
    setLog(lg ?? []);
    setCheckpoints(cps ?? []);
    setLoading(false);
  }, [projectId]);

  useEffect(() => {
    void reload();
  }, [reload, worktreeEvents]);

  useEffect(() => {
    if (!selectedWt || !project) return;
    const wt = worktrees.find((w) => w.id === selectedWt);
    if (!wt) return;
    setWtPatch(undefined);
    void act(() => rpc('git.diff', { projectId, ref: `${wt.baseRef}...${wt.branch}` })).then((d) => {
      setWtPatch(d?.patch ?? '');
      setWtCut(Boolean(d?.truncated));
    });
  }, [selectedWt, worktrees, project, projectId]);

  if (!project) return <EmptyState title="No project">Add a project to review changes.</EmptyState>;
  if (status && !status.isRepo) {
    return (
      <EmptyState icon={<GitBranch className="size-8" />} title="Not a git repository">
        {project.path} is not under git. Initialize a repository to get diffs, isolated worktrees, merges and checkpoints.
      </EmptyState>
    );
  }
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-6xl px-6 py-6">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <h1 className="text-[20px] font-semibold">Code review</h1>
          <Select aria-label="Project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          {status?.branch && (
            <Badge tone="info">
              <GitBranch className="size-3" /> {status.branch}
            </Badge>
          )}
          {status && <Badge tone={status.clean ? 'success' : 'warn'}>{status.clean ? 'clean' : `${status.files.length} changed`}</Badge>}
          <div className="flex-1" />
          <Button icon={<RefreshCw className="size-3.5" />} loading={loading} onClick={() => void reload()}>
            Refresh
          </Button>
        </div>
        <Tabs
          value={tab}
          onValueChange={setTab}
          className="mb-4"
          tabs={[
            { value: 'changes', label: 'Working tree' },
            { value: 'worktrees', label: `Agent branches (${worktrees.filter((w) => w.status === 'active' || w.status === 'conflicted').length})` },
            { value: 'history', label: 'History' },
            { value: 'checkpoints', label: 'Checkpoints' },
          ]}
        />

        {tab === 'changes' && (
          <div className="space-y-3">
            {status && status.files.length > 0 && (
              <Card className="p-3">
                <ul className="grid grid-cols-1 gap-x-6 font-mono text-[12px] md:grid-cols-2">
                  {status.files.map((f) => (
                    <li key={f.path} className="flex gap-2 py-0.5">
                      <span className={cn('w-5', f.index === '?' ? 'text-info' : f.worktree === 'D' || f.index === 'D' ? 'text-danger' : 'text-warn')}>{f.index === '?' ? '??' : `${f.index}${f.worktree}`.replace(/\./g, ' ')}</span>
                      <span className="truncate text-muted">{f.path}</span>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
            {patch === undefined ? <Spinner /> : <DiffView patch={patch} truncated={patchCut} />}
          </div>
        )}

        {tab === 'worktrees' && (
          <div className="grid grid-cols-[340px_1fr] gap-4">
            <div className="space-y-2">
              {worktrees.length === 0 && <p className="text-[12.5px] text-muted">Delegated write tasks get their own branch and worktree. None yet.</p>}
              {worktrees.map((w) => (
                <Card key={w.id} className={cn('cursor-pointer p-3 hover:border-border-strong', selectedWt === w.id && 'border-accent/50')} onClick={() => setSelectedWt(w.id)}>
                  <div className="flex items-center gap-2">
                    <GitBranch className="size-3.5 text-info" />
                    <span className="truncate font-mono text-[12px]">{w.branch}</span>
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-muted">
                    <Badge tone={w.status === 'merged' ? 'success' : w.status === 'conflicted' ? 'danger' : w.status === 'removed' ? 'neutral' : 'info'}>{w.status}</Badge>
                    {w.participantId && <span>by {w.participantId}</span>}
                    <span>· {timeAgo(w.createdAt)}</span>
                  </div>
                  {(w.status === 'active' || w.status === 'conflicted') && (
                    <div className="mt-2 flex gap-1.5">
                      <Button
                        size="xs"
                        variant="primary"
                        icon={<GitMerge className="size-3" />}
                        onClick={async (e) => {
                          e.stopPropagation();
                          const ok = await window.alien.confirm({ title: 'Merge agent branch', message: `Merge ${w.branch} into ${status?.branch ?? 'the current branch'}?`, detail: 'Conflicts are checked first; nothing changes if the merge would conflict.', confirmLabel: 'Merge' });
                          if (!ok) return;
                          const r = await act(() => rpc('git.mergeWorktree', { worktreeId: w.id }));
                          if (r) useApp.getState().notify(r.merged ? 'success' : 'warning', r.message + (r.conflicts.length ? ` (${r.conflicts.join(', ')})` : ''));
                          void reload();
                        }}
                      >
                        Merge
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        icon={<Trash2 className="size-3" />}
                        onClick={async (e) => {
                          e.stopPropagation();
                          const ok = await window.alien.confirm({ title: 'Remove worktree', message: `Remove the worktree for ${w.branch}?`, detail: 'The branch is kept; the worktree folder is deleted.', confirmLabel: 'Remove', danger: true });
                          if (ok) await act(() => rpc('git.removeWorktree', { worktreeId: w.id }), 'Worktree removed');
                          void reload();
                        }}
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </Card>
              ))}
            </div>
            <div>{selectedWt ? wtPatch === undefined ? <Spinner /> : <DiffView patch={wtPatch} truncated={wtCut} /> : <EmptyState title="Select a branch">Its changes relative to the base appear here.</EmptyState>}</div>
          </div>
        )}

        {tab === 'history' && (
          <Card className="divide-y divide-border">
            {log.map((c) => (
              <div key={c.sha} className="flex items-center gap-3 px-3 py-2 text-[12.5px]">
                <History className="size-3.5 text-faint" />
                <span className="font-mono text-[11.5px] text-faint">{c.sha.slice(0, 8)}</span>
                <span className="min-w-0 flex-1 truncate">{c.subject}</span>
                {c.trailers?.['Murmuration-Agent'] && <Badge tone="success">agent: {c.trailers['Murmuration-Agent']}</Badge>}
                <span className="text-muted">{c.author}</span>
                <span className="text-[11px] text-faint">{timeAgo(c.date)}</span>
              </div>
            ))}
          </Card>
        )}

        {tab === 'checkpoints' && (
          <div className="space-y-3">
            <Card className="flex items-center gap-2 p-3">
              <Bookmark className="size-4 text-info" />
              <Input value={cpName} onChange={(e) => setCpName(e.target.value)} placeholder="Describe this checkpoint (e.g. before refactor)" />
              <Button
                variant="primary"
                disabled={!cpName.trim()}
                onClick={async () => {
                  await act(() => rpc('git.checkpoint', { projectId, description: cpName.trim() }), 'Checkpoint saved');
                  setCpName('');
                  void reload();
                }}
              >
                Save checkpoint
              </Button>
            </Card>
            {checkpoints.map((c) => (
              <Card key={c.id} className="flex items-center gap-3 p-3 text-[12.5px]">
                <Bookmark className="size-3.5 text-faint" />
                <span className="flex-1 font-medium">{c.description}</span>
                <span className="font-mono text-[11.5px] text-faint">{c.sha.slice(0, 10)}</span>
                <span className="text-[11.5px] text-faint">{timeAgo(c.createdAt)}</span>
                <Button
                  size="xs"
                  variant="danger"
                  icon={<RotateCcw className="size-3" />}
                  onClick={async () => {
                    const ok = await window.alien.confirm({
                      title: 'Roll back',
                      message: `Restore the working tree to “${c.description}”?`,
                      detail: 'Current uncommitted changes are replaced. A safety checkpoint of the current state is saved first.',
                      confirmLabel: 'Roll back',
                      danger: true,
                    });
                    if (!ok) return;
                    const r = await act(() => rpc('git.rollback', { checkpointId: c.id }));
                    if (r) useApp.getState().notify('success', r.message);
                    void reload();
                  }}
                >
                  Roll back
                </Button>
              </Card>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
