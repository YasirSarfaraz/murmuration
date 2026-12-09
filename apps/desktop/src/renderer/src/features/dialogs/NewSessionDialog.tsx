import { useEffect, useMemo, useState } from 'react';
import { Check, Crown } from 'lucide-react';
import type { CollaborationMode, ParticipantRole, ProviderInfo, WorkflowDefinition } from '@alien/shared';
import { Badge, Button, Field, Input, Modal, Select, Switch } from '../../components/ui';
import { cn, MODE_INFO, ROLE_LABEL } from '../../lib/format';
import { rpc } from '../../lib/rpc';
import { act, useApp } from '../../store/app';

interface Pick {
  providerId: string;
  role: ParticipantRole;
  model: string;
}

const MODES: CollaborationMode[] = ['lead_workers', 'single', 'review', 'parallel', 'debate', 'consensus', 'automatic', 'custom'];

function usable(p: ProviderInfo): boolean {
  return p.config.enabled && p.install.state === 'installed' && p.auth.state !== 'unauthenticated';
}

export function NewSessionDialog() {
  const open = useApp((s) => s.newSessionOpen);
  const setOpen = useApp((s) => s.setNewSessionOpen);
  const projects = useApp((s) => s.projects);
  const providers = useApp((s) => s.providers);
  const activeProjectId = useApp((s) => s.activeProjectId);
  const settings = useApp((s) => s.settings);
  const [projectId, setProjectId] = useState('');
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<CollaborationMode>('lead_workers');
  const [picks, setPicks] = useState<Pick[]>([]);
  const [primary, setPrimary] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [depth, setDepth] = useState(3);
  const [concurrency, setConcurrency] = useState(4);
  const [worktrees, setWorktrees] = useState(true);
  const [autoInbox, setAutoInbox] = useState(true);
  const [skillPack, setSkillPack] = useState(false);
  const [creating, setCreating] = useState(false);
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([]);
  const [workflowId, setWorkflowId] = useState('');

  const available = useMemo(() => providers.filter((p) => p.config.enabled && p.id !== 'mock' ? true : p.config.enabled), [providers]);

  useEffect(() => {
    if (!open) return;
    const preset = useApp.getState().newSessionPreset;
    setProjectId(activeProjectId ?? projects[0]?.id ?? '');
    setMode(preset?.mode ?? settings?.defaultMode ?? 'lead_workers');
    const ready = providers.filter(usable);
    const preferred = settings?.defaultPrimaryProvider && ready.find((p) => p.id === settings.defaultPrimaryProvider) ? settings.defaultPrimaryProvider : ready[0]?.id;
    const initial: Pick[] = ready.slice(0, 3).map((p) => ({ providerId: p.id, role: p.id === preferred ? 'lead' : 'consultant', model: '' }));
    setPicks(initial);
    setPrimary(preferred ?? '');
    setTitle('');
    void rpc('workflows.list', {})
      .then((list) => {
        setWorkflows(list);
        const wanted = useApp.getState().newSessionPreset?.workflowId;
        setWorkflowId((current) => (wanted && list.some((w) => w.id === wanted) ? wanted : current && list.some((w) => w.id === current) ? current : (list[0]?.id ?? '')));
      })
      .catch(() => setWorkflows([]));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (p: ProviderInfo) => {
    if (picks.some((x) => x.providerId === p.id)) {
      const next = picks.filter((x) => x.providerId !== p.id);
      setPicks(next);
      if (primary === p.id) setPrimary(next[0]?.providerId ?? '');
    } else {
      setPicks([...picks, { providerId: p.id, role: picks.length === 0 ? 'lead' : 'consultant', model: '' }]);
      if (!primary) setPrimary(p.id);
    }
  };

  const create = async () => {
    if (!projectId || picks.length === 0) return;
    setCreating(true);
    const participants = picks.map((p) => ({ providerId: p.providerId, role: p.providerId === primary ? ('lead' as const) : p.role === 'lead' ? ('worker' as const) : p.role, model: p.model || undefined }));
    const detail = await act(() =>
      rpc('sessions.create', {
        projectId,
        title: title || undefined,
        mode,
        workflowId: mode === 'custom' && workflowId ? workflowId : undefined,
        participants,
        primaryParticipantId: primary,
        settings: { maxDelegationDepth: depth, maxConcurrentRuns: concurrency, useWorktrees: worktrees, autoDeliverInbox: autoInbox, skillPack: skillPack ? 'superpowers' : undefined },
      }),
    );
    setCreating(false);
    if (detail) {
      useApp.setState((s) => ({ sessions: [detail.session, ...s.sessions.filter((x) => x.id !== detail.session.id)] }));
      setOpen(false);
      useApp.getState().openSession(detail.session.id);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={setOpen}
      title="New session"
      description="Choose the agents, who leads, and how they collaborate."
      width="max-w-3xl"
      footer={
        <>
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="primary" loading={creating} disabled={!projectId || picks.length === 0 || !primary || (mode === 'custom' && !workflowId)} onClick={() => void create()}>
            Start session
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Project">
            <Select className="w-full" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              {projects.length === 0 && <option value="">Add a project first</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} {p.isGitRepo ? '' : '(not a git repo)'}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Title (optional)">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Taken from your first message" />
          </Field>
        </div>

        <div>
          <div className="mb-2 text-[12px] font-medium text-muted">Collaboration mode</div>
          <div className="grid grid-cols-4 gap-2">
            {MODES.map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={cn('rounded-xl border px-3 py-2 text-left transition-colors', mode === m ? 'border-accent bg-accent-soft' : 'border-border hover:border-border-strong')}
              >
                <div className="text-[12.5px] font-semibold">{MODE_INFO[m]!.label}</div>
                <div className="mt-0.5 line-clamp-2 text-[11px] text-muted">{MODE_INFO[m]!.description}</div>
              </button>
            ))}
          </div>
          {mode === 'custom' && (
            <div className="mt-3 flex items-end gap-3">
              <Field label="Workflow" className="flex-1">
                <Select className="w-full" value={workflowId} onChange={(e) => setWorkflowId(e.target.value)}>
                  {workflows.length === 0 && <option value="">No workflows yet</option>}
                  {workflows.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} · {w.steps.length} steps{w.builtin ? ' (built-in)' : ''}
                    </option>
                  ))}
                </Select>
              </Field>
              <Button
                onClick={() => {
                  setOpen(false);
                  useApp.getState().navigate('workflows');
                }}
              >
                Open builder
              </Button>
            </div>
          )}
        </div>

        <div>
          <div className="mb-2 text-[12px] font-medium text-muted">Agents</div>
          <div className="space-y-1.5">
            {available.map((p) => {
              const picked = picks.find((x) => x.providerId === p.id);
              const ok = usable(p);
              return (
                <div key={p.id} className={cn('flex items-center gap-3 rounded-xl border px-3 py-2', picked ? 'border-accent/40 bg-accent-soft/40' : 'border-border')}>
                  <button
                    disabled={!ok && !picked}
                    onClick={() => toggle(p)}
                    className={cn('flex size-5 items-center justify-center rounded-md border', picked ? 'border-accent bg-accent text-accent-fg' : 'border-border-strong', !ok && !picked && 'opacity-40')}
                    aria-label={`Include ${p.displayName}`}
                  >
                    {picked && <Check className="size-3.5" />}
                  </button>
                  <span className="size-2.5 rounded-full" style={{ background: p.color }} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold">
                      {p.displayName}
                      <span className="text-[11px] font-normal text-faint">{p.vendor}</span>
                      {p.verification === 'unverified' && <Badge tone="warn">unverified</Badge>}
                      {p.verification === 'partial' && (
                        <span title={p.verificationNote}>
                          <Badge tone="info">partly verified</Badge>
                        </span>
                      )}
                    </div>
                    <div className="text-[11.5px] text-muted">
                      {p.install.state !== 'installed' ? 'Not installed' : p.auth.state === 'authenticated' ? `Signed in${p.auth.plan ? ` · ${p.auth.plan}` : ''}` : `Auth: ${p.auth.state}`}
                    </div>
                  </div>
                  {picked && (
                    <>
                      <button
                        onClick={() => setPrimary(p.id)}
                        className={cn('flex items-center gap-1 rounded-md px-2 py-1 text-[12px]', primary === p.id ? 'bg-warn-soft text-warn' : 'text-muted hover:bg-panel-2')}
                      >
                        <Crown className="size-3.5" /> {primary === p.id ? 'Primary' : 'Make primary'}
                      </button>
                      {primary !== p.id && (
                        <Select aria-label={`Role of ${p.displayName}`} className="h-7 text-[12px]" value={picked.role} onChange={(e) => setPicks(picks.map((x) => (x.providerId === p.id ? { ...x, role: e.target.value as ParticipantRole } : x)))}>
                          {(['worker', 'consultant', 'reviewer', 'judge'] as ParticipantRole[]).map((r) => (
                            <option key={r} value={r}>
                              {ROLE_LABEL[r]}
                            </option>
                          ))}
                        </Select>
                      )}
                      <Select aria-label={`Model for ${p.displayName}`} className="h-7 max-w-[180px] text-[12px]" value={picked.model} onChange={(e) => setPicks(picks.map((x) => (x.providerId === p.id ? { ...x, model: e.target.value } : x)))}>
                        <option value="">Default model</option>
                        {p.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </Select>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div>
          <button className="text-[12px] font-medium text-info hover:underline" onClick={() => setAdvanced(!advanced)}>
            {advanced ? 'Hide' : 'Show'} limits & isolation
          </button>
          {advanced && (
            <div className="mt-3 grid grid-cols-2 gap-3 rounded-xl border border-border p-3">
              <Field label="Max delegation depth" hint="How many hand-off levels deep agents may go.">
                <Input type="number" min={0} max={8} value={depth} onChange={(e) => setDepth(Number(e.target.value))} />
              </Field>
              <Field label="Max concurrent agents in this session">
                <Input type="number" min={1} max={16} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} />
              </Field>
              <Switch checked={worktrees} onChange={setWorktrees} label="Isolate delegated write tasks in git worktrees" />
              <Switch checked={autoInbox} onChange={setAutoInbox} label="Deliver asynchronous results to agents automatically" />
              <div>
                <Switch checked={skillPack} onChange={setSkillPack} label="Attach the superpowers skills (Claude Code, Codex)" />
                <p className="mt-1 pl-11 text-[11px] leading-relaxed text-faint">
                  Test-driven development, systematic debugging, verification before completion, code review and plan writing (obra/superpowers, MIT). Guidance only — no hooks or scripts. Loaded for this session only; your agents’ own settings are not changed.
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
