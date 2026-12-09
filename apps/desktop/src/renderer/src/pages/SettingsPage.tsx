import { useEffect, useState } from 'react';
import { FolderOpen, Save } from 'lucide-react';
import type { AppSettings, CollaborationMode, PermissionProfile } from '@alien/shared';
import { Button, Card, Field, Input, SectionTitle, Select, Spinner, Tabs } from '../components/ui';
import { PermissionEditor } from '../features/session/SessionSidebar';
import { MODE_INFO, ROLE_LABEL } from '../lib/format';
import { rpc } from '../lib/rpc';
import { act, useApp } from '../store/app';

export function SettingsPage() {
  const settings = useApp((s) => s.settings);
  const providers = useApp((s) => s.providers);
  const info = useApp((s) => s.info);
  const [draft, setDraft] = useState<AppSettings | undefined>(settings);
  const [role, setRole] = useState<'lead' | 'worker' | 'consultant' | 'reviewer'>('lead');
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(settings), [settings]);
  if (!draft) return <div className="flex flex-1 items-center justify-center"><Spinner /></div>;
  const set = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => setDraft({ ...draft, [key]: value });
  const ss = draft.defaultSessionSettings;
  const save = async () => {
    setSaving(true);
    const next = await act(() => rpc('settings.update', { patch: draft as unknown as Record<string, unknown> }), 'Settings saved');
    setSaving(false);
    if (next) {
      useApp.setState({ settings: next });
      await useApp.getState().applyTheme(next.theme);
    }
  };
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl px-6 py-6">
        <div className="mb-5 flex items-center justify-between">
          <h1 className="text-[20px] font-semibold">Settings</h1>
          <Button variant="primary" icon={<Save className="size-3.5" />} loading={saving} onClick={() => void save()}>
            Save changes
          </Button>
        </div>
        <div className="space-y-4">
          <Card className="p-4">
            <SectionTitle>Appearance</SectionTitle>
            <Field label="Theme">
              <Select value={draft.theme} onChange={(e) => set('theme', e.target.value as AppSettings['theme'])}>
                <option value="dark">Dark</option>
                <option value="light">Light</option>
                <option value="system">Follow Windows</option>
              </Select>
            </Field>
          </Card>

          <Card className="p-4">
            <SectionTitle>Collaboration defaults</SectionTitle>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Default mode for new sessions">
                <Select className="w-full" value={draft.defaultMode} onChange={(e) => set('defaultMode', e.target.value as CollaborationMode)}>
                  {Object.entries(MODE_INFO).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Default primary agent">
                <Select className="w-full" value={draft.defaultPrimaryProvider ?? ''} onChange={(e) => set('defaultPrimaryProvider', e.target.value || undefined)}>
                  <option value="">First available</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.displayName}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </Card>

          <Card className="p-4">
            <SectionTitle>Execution budgets & concurrency</SectionTitle>
            <div className="grid grid-cols-3 gap-3">
              <Field label="Max concurrent agent turns (all sessions)">
                <Input type="number" min={1} max={16} value={draft.maxConcurrentRuns} onChange={(e) => set('maxConcurrentRuns', Number(e.target.value))} />
              </Field>
              <Field label="Max concurrent turns per provider" hint="Protects subscription rate limits.">
                <Input type="number" min={1} max={16} value={draft.maxConcurrentRunsPerProvider} onChange={(e) => set('maxConcurrentRunsPerProvider', Number(e.target.value))} />
              </Field>
              <Field label="Max delegation depth">
                <Input type="number" min={0} max={8} value={ss.maxDelegationDepth} onChange={(e) => set('defaultSessionSettings', { ...ss, maxDelegationDepth: Number(e.target.value) })} />
              </Field>
              <Field label="Tasks per session">
                <Input type="number" min={1} max={500} value={ss.maxTasks} onChange={(e) => set('defaultSessionSettings', { ...ss, maxTasks: Number(e.target.value) })} />
              </Field>
              <Field label="Task timeout (minutes)">
                <Input type="number" min={1} max={1440} value={Math.round(ss.taskTimeoutSec / 60)} onChange={(e) => set('defaultSessionSettings', { ...ss, taskTimeoutSec: Number(e.target.value) * 60 })} />
              </Field>
              <Field label="Session budget (agent-minutes)">
                <Input type="number" min={1} max={10080} value={ss.sessionBudgetMinutes} onChange={(e) => set('defaultSessionSettings', { ...ss, sessionBudgetMinutes: Number(e.target.value) })} />
              </Field>
              <Field label="Synchronous wait limit (minutes)" hint="ask_agent returns a task id after this.">
                <Input type="number" min={1} max={60} value={Math.round(ss.syncWaitSec / 60)} onChange={(e) => set('defaultSessionSettings', { ...ss, syncWaitSec: Number(e.target.value) * 60 })} />
              </Field>
              <Field label="Turns per task">
                <Input type="number" min={1} max={200} value={ss.maxTurnsPerTask} onChange={(e) => set('defaultSessionSettings', { ...ss, maxTurnsPerTask: Number(e.target.value) })} />
              </Field>
              <Field label="Debate rounds / review rounds">
                <div className="flex gap-2">
                  <Input type="number" min={1} max={6} value={ss.debateRounds} onChange={(e) => set('defaultSessionSettings', { ...ss, debateRounds: Number(e.target.value) })} />
                  <Input type="number" min={1} max={10} value={ss.reviewRounds} onChange={(e) => set('defaultSessionSettings', { ...ss, reviewRounds: Number(e.target.value) })} />
                </div>
              </Field>
            </div>
          </Card>

          <Card className="p-4">
            <SectionTitle>Default permissions by role</SectionTitle>
            <Tabs value={role} onValueChange={(v) => setRole(v as typeof role)} className="mb-3" tabs={(['lead', 'worker', 'consultant', 'reviewer'] as const).map((r) => ({ value: r, label: ROLE_LABEL[r] }))} />
            <PermissionEditor
              value={draft.defaultPermissions[role]}
              onChange={(p: PermissionProfile) => set('defaultPermissions', { ...draft.defaultPermissions, [role]: p })}
            />
            <p className="mt-3 text-[11.5px] text-faint">
              Destructive commands (recursive deletes, history rewrites, pushes, publishing) and merges always require your approval, whatever these settings say.
            </p>
          </Card>

          <Card className="p-4">
            <SectionTitle>Terminals</SectionTitle>
            <Field label="Default shell">
              <Select value={draft.defaultTerminalProfile} onChange={(e) => set('defaultTerminalProfile', e.target.value)}>
                {draft.terminalProfiles.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </Select>
            </Field>
          </Card>

          <Card className="p-4">
            <SectionTitle>Storage & logging</SectionTitle>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Data folder" hint="Database, logs and redacted run transcripts.">
                <div className="flex gap-2">
                  <Input readOnly value={info?.dataDir ?? ''} />
                  <Button icon={<FolderOpen className="size-3.5" />} onClick={() => info && void window.alien.showItem(info.dataDir)}>
                    Open
                  </Button>
                </div>
              </Field>
              <Field label="Worktree folder" hint="Isolated checkouts for parallel agent work.">
                <Input value={draft.worktreeRoot ?? ''} placeholder="%LOCALAPPDATA%\\Murmuration\\wt" onChange={(e) => set('worktreeRoot', e.target.value || undefined)} />
              </Field>
              <Field label="Log level">
                <Select value={draft.logLevel} onChange={(e) => set('logLevel', e.target.value as AppSettings['logLevel'])}>
                  <option value="debug">Debug</option>
                  <option value="info">Info</option>
                  <option value="warn">Warnings</option>
                  <option value="error">Errors</option>
                </Select>
              </Field>
              <Field label="Telemetry">
                <Input readOnly value="Off — Murmuration sends no telemetry" />
              </Field>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
