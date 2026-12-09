import { useState, type CSSProperties } from 'react';
import { ArrowRight, Crown, Plus, Settings2, Trash2, X } from 'lucide-react';
import type { Participant, PermissionProfile, ProviderInfo, Session, Task } from '@alien/shared';
import { TypingDots } from '../../components/bento';
import { AgentAvatar, AgentChip, StatusDot } from '../../components/identity';
import { Badge, Button, Field, IconButton, Input, Meter, Modal, SectionTitle, Select, Switch, Tabs } from '../../components/ui';
import { cn, duration, resetIn, ROLE_LABEL } from '../../lib/format';
import { rpc } from '../../lib/rpc';
import { act, useApp, type SessionData } from '../../store/app';
import { MemoryPanel } from './MemoryPanel';

export function SessionSidebar({ data }: { data: SessionData }) {
  const { session, participants, tasks, approvals } = data.detail;
  const providers = useApp((s) => s.providers);
  const [editing, setEditing] = useState<Participant | undefined>();
  const [adding, setAdding] = useState(false);
  const pending = approvals.filter((a) => a.status === 'pending');
  const agentTasks = tasks.filter((t) => t.kind !== 'user_turn');
  const lastUsage = [...data.runs].reverse().find((r) => r.usage?.contextWindow);
  const [tab, setTab] = useState<'overview' | 'memory'>('overview');

  return (
    <div className="flex h-full flex-col overflow-y-auto px-4 py-4">
      <Tabs
        className="mb-4"
        value={tab}
        onValueChange={(v) => setTab(v as 'overview' | 'memory')}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'memory', label: 'Memory' },
        ]}
      />
      {tab === 'memory' ? (
        <MemoryPanel session={session} />
      ) : (
      <>
      <SectionTitle action={<IconButton label="Add participant" onClick={() => setAdding(true)}><Plus className="size-4" /></IconButton>}>Participants</SectionTitle>
      <ul className="mb-5 space-y-1.5">
        {participants.map((p) => {
          const provider = providers.find((x) => x.id === p.providerId);
          return (
            <li key={p.id} className="group rounded-xl border border-border bg-panel px-2.5 py-2">
              <div className="flex items-center gap-2">
                <AgentAvatar actor={p.id} participants={participants} size={26} busy={p.status === 'working'} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-semibold">{p.displayName}</span>
                    {p.id === session.primaryParticipantId && (
                      <span title="Primary agent">
                        <Crown className="size-3.5 text-warn" />
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-[11.5px] text-muted">
                    {p.status === 'working' ? <TypingDots className="text-accent" /> : <StatusDot status={p.status} />}
                    <span className="truncate">{p.statusDetail ?? p.status}</span>
                  </div>
                </div>
                <IconButton label="Configure participant" className="opacity-0 group-hover:opacity-100" onClick={() => setEditing(p)}>
                  <Settings2 className="size-3.5" />
                </IconButton>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1 pl-[34px]">
                <Badge>{ROLE_LABEL[p.role]}</Badge>
                <Badge tone="neutral">{p.model ?? provider?.defaultModel ?? 'default model'}</Badge>
                {p.permissions.fileWrite === 'none' && <Badge tone="info">read-only</Badge>}
                {provider && provider.auth.state !== 'authenticated' && <Badge tone="warn">{provider.auth.state}</Badge>}
              </div>
            </li>
          );
        })}
      </ul>

      {pending.length > 0 && (
        <>
          <SectionTitle>Pending approvals</SectionTitle>
          <ul className="mb-5 space-y-1.5">
            {pending.map((a) => (
              <li key={a.id} className="rounded-xl border border-warn/40 bg-warn-soft px-2.5 py-2 text-[12px]">
                <div className="mb-1 flex items-center gap-1.5">
                  <AgentChip actor={a.participantId} participants={participants} />
                  <Badge tone={a.risk === 'high' ? 'danger' : 'warn'}>{a.risk}</Badge>
                </div>
                <div className="mb-1.5 line-clamp-2 font-medium">{a.title}</div>
                <div className="flex gap-1">
                  <Button size="xs" variant="primary" onClick={() => void act(() => rpc('approvals.respond', { approvalId: a.id, decision: 'allow_once' }))}>
                    Allow
                  </Button>
                  <Button size="xs" variant="danger" onClick={() => void act(() => rpc('approvals.respond', { approvalId: a.id, decision: 'deny' }))}>
                    Deny
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      <SectionTitle>Tasks</SectionTitle>
      {agentTasks.length === 0 ? (
        <p className="mb-5 text-[12px] text-faint">No inter-agent tasks yet. Agents create them with ask_agent, delegate_task and request_review.</p>
      ) : (
        <ul className="mb-5 space-y-1">
          {agentTasks
            .slice()
            .reverse()
            .map((t) => (
              <TaskLine key={t.id} task={t} participants={participants} />
            ))}
        </ul>
      )}

      <SectionTitle>Usage</SectionTitle>
      <div className="mb-5 space-y-3">
        {[...new Set(participants.map((p) => p.providerId))].map((pid) => {
          const provider = providers.find((x) => x.id === pid);
          if (!provider) return null;
          return <UsageBlock key={pid} provider={provider} />;
        })}
        {lastUsage?.usage && (
          <div className="text-[11.5px] text-muted">
            Last turn: {(lastUsage.usage.inputTokens ?? 0).toLocaleString()} in / {(lastUsage.usage.outputTokens ?? 0).toLocaleString()} out tokens
            {lastUsage.usage.contextWindow ? ` · context window ${(lastUsage.usage.contextWindow / 1000).toFixed(0)}k` : ''}
          </div>
        )}
      </div>

      <SectionTitle>Limits</SectionTitle>
      <SessionLimits session={session} />
      </>
      )}

      {editing && <ParticipantEditor session={session} participant={editing} provider={providers.find((p) => p.id === editing.providerId)} onClose={() => setEditing(undefined)} />}
      {adding && <AddParticipant session={session} providers={providers} onClose={() => setAdding(false)} />}
    </div>
  );
}

function TaskLine({ task, participants }: { task: Task; participants: Participant[] }) {
  const running = task.status === 'running' || task.status === 'queued';
  return (
    <li className="rounded-lg border border-border bg-panel px-2.5 py-1.5 text-[12px]">
      <div className="flex items-center gap-1">
        <AgentChip short actor={task.requester} participants={participants} />
        <ArrowRight className="size-3 text-faint" />
        <AgentChip short actor={task.assignee} participants={participants} />
        <span className="ml-auto">
          <Badge tone={task.status === 'completed' ? 'success' : running ? 'info' : 'danger'}>{task.status.replace('_', ' ')}</Badge>
        </span>
      </div>
      <div className="mt-0.5 line-clamp-2 text-muted">{task.title}</div>
      {task.contextMemoryIds && task.contextMemoryIds.length > 0 && (
        <div className="mt-1 text-[11px] text-accent" title="Shared-memory entries included in this task's hand-off (see the Memory tab)">
          hand-off used {task.contextMemoryIds.length} memor{task.contextMemoryIds.length === 1 ? 'y' : 'ies'}
        </div>
      )}
      <div className="mt-0.5 flex items-center justify-between text-[11px] text-faint">
        <span>
          {task.kind} · depth {task.depth} · {duration(task.startedAt ?? task.createdAt, task.completedAt)}
        </span>
        {running && (
          <button className="text-danger hover:underline" onClick={() => void act(() => rpc('tasks.cancel', { taskId: task.id }), 'Task cancelled')}>
            Cancel
          </button>
        )}
      </div>
    </li>
  );
}

function UsageBlock({ provider }: { provider: ProviderInfo }) {
  const usage = provider.usage;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-[12px]">
        <span className="agent-ink font-medium" style={{ '--agent': provider.color } as CSSProperties}>
          {provider.displayName}
        </span>
        {provider.auth.plan && <span className="text-faint">{provider.auth.plan}</span>}
      </div>
      {usage?.windows.length ? (
        usage.windows.map((w) => (
          <div key={w.label} className="mb-1">
            <div className="flex justify-between text-[11px] text-muted">
              <span>{w.label}</span>
              <span>
                {w.usedPercent}%{resetIn(w.resetsAt) ? ` · ${resetIn(w.resetsAt)}` : ''}
              </span>
            </div>
            <Meter value={w.usedPercent} />
          </div>
        ))
      ) : (
        <div className="text-[11.5px] text-faint">{provider.capabilities.usage ? 'Reported after the first run.' : 'Not exposed by this provider.'}</div>
      )}
    </div>
  );
}

function SessionLimits({ session }: { session: Session }) {
  const s = session.settings;
  const rows: [string, string][] = [
    ['Delegation depth', String(s.maxDelegationDepth)],
    ['Concurrent agents', String(s.maxConcurrentRuns)],
    ['Task budget', String(s.maxTasks)],
    ['Task timeout', `${Math.round(s.taskTimeoutSec / 60)} min`],
    ['Session budget', `${s.sessionBudgetMinutes} agent-min`],
    ['Worktrees', s.useWorktrees ? 'on' : 'off'],
    ['Skill pack', s.skillPack ?? 'none'],
  ];
  return (
    <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[12px]">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="text-right font-medium">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function PermissionEditor({ value, onChange }: { value: PermissionProfile; onChange: (p: PermissionProfile) => void }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="File writes">
        <Select className="w-full" value={value.fileWrite} onChange={(e) => onChange({ ...value, fileWrite: e.target.value as PermissionProfile['fileWrite'] })}>
          <option value="none">None (read-only)</option>
          <option value="worktree">Own worktree only</option>
          <option value="project">Project directory</option>
        </Select>
      </Field>
      <Field label="Shell commands">
        <Select className="w-full" value={value.shell} onChange={(e) => onChange({ ...value, shell: e.target.value as PermissionProfile['shell'] })}>
          <option value="deny">Deny</option>
          <option value="ask">Ask every time</option>
          <option value="allowlist">Allowlisted, ask for others</option>
          <option value="allow">Allow (destructive still asks)</option>
        </Select>
      </Field>
      <Field label="Network">
        <Select className="w-full" value={value.network} onChange={(e) => onChange({ ...value, network: e.target.value as PermissionProfile['network'] })}>
          <option value="deny">Deny</option>
          <option value="ask">Ask</option>
          <option value="allow">Allow</option>
        </Select>
      </Field>
      <div className="flex flex-col justify-end gap-2 pb-1">
        <Switch checked={value.canDelegate} onChange={(v) => onChange({ ...value, canDelegate: v })} label="May consult / delegate" />
        <Switch checked={value.autoApproveReads} onChange={(v) => onChange({ ...value, autoApproveReads: v })} label="Auto-approve reads in project" />
      </div>
      <div className="col-span-2">
        <Field label="Allowlisted command prefixes (one per line)">
          <textarea
            className="h-24 w-full rounded-lg border border-border bg-bg-sunken p-2 font-mono text-[12px]"
            value={value.shellAllowlist.join('\n')}
            onChange={(e) => onChange({ ...value, shellAllowlist: e.target.value.split('\n').map((l) => l.trim()).filter(Boolean) })}
          />
        </Field>
      </div>
    </div>
  );
}

function ParticipantEditor({ session, participant, provider, onClose }: { session: Session; participant: Participant; provider?: ProviderInfo; onClose: () => void }) {
  const [role, setRole] = useState(participant.role);
  const [model, setModel] = useState(participant.model ?? '');
  const [perms, setPerms] = useState(participant.permissions);
  const save = async () => {
    const ok = await act(() => rpc('sessions.updateParticipant', { sessionId: session.id, participantId: participant.id, role, model, permissions: perms }), 'Participant updated');
    if (ok) onClose();
  };
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={`${participant.displayName} · ${participant.id}`}
      description="Changes apply to the agent’s next turn."
      footer={
        <>
          {participant.id !== session.primaryParticipantId && (
            <>
              <Button variant="ghost" icon={<Crown className="size-3.5" />} onClick={() => void act(() => rpc('sessions.update', { sessionId: session.id, primaryParticipantId: participant.id }), 'Primary agent changed').then(onClose)}>
                Make primary
              </Button>
              <Button variant="danger" icon={<Trash2 className="size-3.5" />} onClick={() => void act(() => rpc('sessions.removeParticipant', { sessionId: session.id, participantId: participant.id }), 'Participant removed').then(onClose)}>
                Remove
              </Button>
            </>
          )}
          <div className="flex-1" />
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Role">
            <Select className="w-full" value={role} onChange={(e) => setRole(e.target.value as Participant['role'])}>
              {Object.entries(ROLE_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Model">
            <Select className="w-full" value={model} onChange={(e) => setModel(e.target.value)}>
              <option value="">Provider default</option>
              {(provider?.models ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <PermissionEditor value={perms} onChange={setPerms} />
      </div>
    </Modal>
  );
}

function AddParticipant({ session, providers, onClose }: { session: Session; providers: ProviderInfo[]; onClose: () => void }) {
  const usable = providers.filter((p) => p.config.enabled && p.install.state === 'installed');
  const [providerId, setProviderId] = useState(usable[0]?.id ?? '');
  const [role, setRole] = useState<Participant['role']>('consultant');
  const [id, setId] = useState('');
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title="Add a participant"
      width="max-w-md"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!providerId}
            onClick={() =>
              void act(() => rpc('sessions.addParticipant', { sessionId: session.id, participant: { providerId, role, id: id.trim() || undefined } }), 'Participant added').then((r) => r && onClose())
            }
          >
            Add
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Agent">
          <Select className="w-full" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
            {usable.map((p) => (
              <option key={p.id} value={p.id}>
                {p.displayName} ({p.vendor})
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Role">
          <Select className="w-full" value={role} onChange={(e) => setRole(e.target.value as Participant['role'])}>
            {Object.entries(ROLE_LABEL)
              .filter(([k]) => k !== 'lead')
              .map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
          </Select>
        </Field>
        <Field label="Handle (optional)" hint="Lowercase id other agents use, e.g. “reviewer”. Defaults to the provider id.">
          <Input value={id} onChange={(e) => setId(e.target.value.toLowerCase())} placeholder={providerId} />
        </Field>
      </div>
    </Modal>
  );
}

export function CloseButton({ onClick }: { onClick: () => void }) {
  return (
    <IconButton label="Close" onClick={onClick}>
      <X className={cn('size-4')} />
    </IconButton>
  );
}
