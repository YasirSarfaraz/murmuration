import { useMemo, useState } from 'react';
import { CheckCircle2, CircleAlert, CircleHelp, Download, ExternalLink, KeyRound, LogIn, LogOut, Plus, RefreshCw, Settings2, ShieldQuestion, Stethoscope, Trash2, UserPlus, Users } from 'lucide-react';
import type { ProviderCapabilities, ProviderInfo } from '@alien/shared';
import { Badge, Button, Card, Field, IconButton, Input, Meter, Modal, Select, Switch } from '../components/ui';
import { cn, resetIn, timeAgo } from '../lib/format';
import { rpc } from '../lib/rpc';
import { act, useApp } from '../store/app';

const CAP_LABEL: Record<keyof ProviderCapabilities, string> = {
  streaming: 'Streaming',
  multiTurnProcess: 'Persistent process',
  resume: 'Session resume',
  cancel: 'Cancel',
  steer: 'Mid-turn steering',
  permissionRequests: 'Permission requests',
  modelDiscovery: 'Model discovery',
  usage: 'Usage / quota',
  contextWindow: 'Context window',
  mcp: 'MCP tools',
  toolEvents: 'Tool events',
  images: 'Images',
  sandbox: 'Sandbox',
  loginFlow: 'Sign-in flow',
  logoutFlow: 'Sign-out flow',
  reasoning: 'Reasoning',
};

function AuthLine({ p }: { p: ProviderInfo }) {
  if (p.checking && p.auth.state !== 'authenticated') {
    return (
      <span className="flex items-center gap-1.5 text-muted">
        <RefreshCw className="size-4 animate-spin" /> Checking installation and sign-in…
      </span>
    );
  }
  if (p.install.state !== 'installed') {
    return (
      <span className="flex items-center gap-1.5 text-muted">
        <CircleHelp className="size-4" /> {p.install.state === 'unknown' ? 'Detecting…' : p.install.state === 'error' ? `Error: ${p.install.error}` : 'Not installed'}
      </span>
    );
  }
  const a = p.auth;
  if (a.state === 'authenticated') {
    return (
      <span className="flex items-center gap-1.5 text-success">
        <CheckCircle2 className="size-4" /> Signed in{a.method ? ` with ${a.method}` : ''}
        {a.plan ? ` · ${a.plan}` : ''}
        {a.account ? <span className="text-muted"> · {a.account}</span> : null}
      </span>
    );
  }
  if (a.state === 'unauthenticated') {
    return (
      <span className="flex items-center gap-1.5 text-warn">
        <CircleAlert className="size-4" /> Not signed in
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5 text-muted">
      <ShieldQuestion className="size-4" /> Sign-in status {a.state}
    </span>
  );
}

const openTerminalPanel = (terminalId?: string) => {
  if (!terminalId) return;
  useApp.getState().setActiveTerminal(terminalId);
  useApp.getState().setBottom(true, 'terminals');
};

/** One additional account: its own sign-in, plan and quota, isolated in its own folder. */
function AccountRow({ a }: { a: ProviderInfo }) {
  const [busy, setBusy] = useState<string>();
  const run = async (key: string, fn: () => Promise<unknown>, success?: string) => {
    setBusy(key);
    await act(fn, success);
    setBusy(undefined);
  };
  const signedIn = a.auth.state === 'authenticated';
  const window5h = a.usage?.windows[0];
  return (
    <li className="reveal card flex flex-col gap-1.5 px-3 py-2.5" data-testid={`account-${a.id}`}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 truncate text-[13px] font-semibold">{a.account!.label}</span>
        <span className="font-mono text-[10.5px] text-faint">{a.id}</span>
        <div className="ml-auto flex items-center gap-1">
          {a.auth.canLogin && (
            <Button size="xs" variant={signedIn ? 'ghost' : 'primary'} loading={busy === 'login'} onClick={() => void run('login', async () => openTerminalPanel((await rpc('providers.login', { providerId: a.id })).terminalId))}>
              <LogIn className="size-3" /> {signedIn ? 'Re-authenticate' : 'Sign in'}
            </Button>
          )}
          {a.auth.canLogout && signedIn && (
            <Button size="xs" variant="ghost" loading={busy === 'logout'} onClick={() => void run('logout', async () => openTerminalPanel((await rpc('providers.logout', { providerId: a.id })).terminalId))}>
              <LogOut className="size-3" /> Sign out
            </Button>
          )}
          <IconButton
            label={`Remove account ${a.account!.label}`}
            onClick={async () => {
              const ok = await window.alien.confirm({
                title: `Remove the “${a.account!.label}” account?`,
                message: 'Its folder is deleted, which removes this account’s sign-in from this computer.',
                detail: `${a.account!.home}\n\nSessions that use it will show it as unavailable. To also end the sign-in on the provider’s side, sign out first.`,
                confirmLabel: 'Remove account',
                danger: true,
              });
              if (!ok) return;
              await run('remove', async () => {
                const r = await rpc('providers.removeAccount', { providerId: a.id, deleteHome: true });
                if (!r.folderDeleted) useApp.getState().notify('warning', `Account removed, but its folder is still in use and was kept: ${r.folder}`);
              }, `Account “${a.account!.label}” removed`);
            }}
          >
            <Trash2 className="size-3.5" />
          </IconButton>
        </div>
      </div>
      <div className="text-[12px]">
        <AuthLine p={a} />
      </div>
      {window5h && (
        <div className="text-[11px] text-muted">
          <div className="flex justify-between">
            <span>{window5h.label}</span>
            <span>
              {window5h.usedPercent}% used{resetIn(window5h.resetsAt) ? ` · ${resetIn(window5h.resetsAt)}` : ''}
            </span>
          </div>
          <Meter value={window5h.usedPercent} />
        </div>
      )}
    </li>
  );
}

/** Accounts of a provider: the default sign-in plus isolated additional accounts. */
function AccountsSection({ p }: { p: ProviderInfo }) {
  const providers = useApp((s) => s.providers);
  const accounts = useMemo(() => providers.filter((x) => x.account?.baseId === p.id), [providers, p.id]);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  if (!p.accounts.supported) {
    return p.accounts.note && p.id !== 'mock' ? (
      <div className="flex items-start gap-2 rounded-[10px] bg-panel-2 px-2.5 py-2 text-[11.5px] text-muted">
        <Users className="mt-0.5 size-3.5 shrink-0" />
        <span>One account only. {p.accounts.note}</span>
      </div>
    ) : null;
  }
  const add = async () => {
    setSaving(true);
    const created = await act(() => rpc('providers.addAccount', { providerId: p.id, label }), `Account “${label.trim()}” added — sign in to it next`);
    setSaving(false);
    if (created) {
      setLabel('');
      setAdding(false);
    }
  };
  return (
    <div>
      <div className="mb-1.5 flex items-center gap-2">
        <span className="text-[11px] font-semibold tracking-wide text-faint uppercase">Accounts</span>
        {!p.accounts.verified && (
          <span title={p.accounts.note}>
            <Badge tone="warn">isolation unverified</Badge>
          </span>
        )}
        <Button size="xs" variant="subtle" className="ml-auto" onClick={() => setAdding((v) => !v)}>
          <UserPlus className="size-3" /> Add account
        </Button>
      </div>
      <ul className="space-y-1.5">
        <li className="flex items-center gap-2 rounded-[10px] bg-panel-2 px-3 py-2 text-[12px]">
          <span className="font-medium">Default</span>
          <span className="text-faint">the CLI’s usual sign-in</span>
        </li>
        {accounts.map((a) => (
          <AccountRow key={a.id} a={a} />
        ))}
      </ul>
      {adding && (
        <form
          className="reveal mt-2 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (label.trim()) void add();
          }}
        >
          <Input autoFocus aria-label="Account name" placeholder="Name, e.g. Work or Personal" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} />
          <Button size="sm" variant="primary" type="submit" loading={saving} disabled={!label.trim()}>
            Add
          </Button>
        </form>
      )}
      <p className="mt-1.5 text-[11px] leading-relaxed text-faint">
        Each account runs the same CLI with its own folder and its own sign-in, and appears as a separate agent you can add to sessions. Quota is tracked per account. Murmuration never switches accounts automatically to get around limits.
      </p>
    </div>
  );
}

function ProviderCard({ p }: { p: ProviderInfo }) {
  const [busy, setBusy] = useState<string | undefined>();
  const [config, setConfig] = useState(false);
  const run = async (key: string, fn: () => Promise<unknown>, success?: string) => {
    setBusy(key);
    await act(fn, success);
    setBusy(undefined);
  };
  const openTerminal = (terminalId?: string) => {
    if (!terminalId) return;
    useApp.getState().setActiveTerminal(terminalId);
    useApp.getState().setBottom(true, 'terminals');
  };
  const installed = p.install.state === 'installed';
  return (
    <Card className={cn('flex flex-col', !p.config.enabled && 'bg-panel-2 shadow-none')} data-testid={`provider-${p.id}`}>
      <div className="flex items-start gap-3 border-b border-border px-4 py-3">
        <span className="mt-1 size-3 rounded-full" style={{ background: p.color, boxShadow: `0 0 0 4px ${p.color}22` }} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[15px] font-semibold">{p.displayName}</span>
            <span className="text-[12px] text-faint">{p.vendor}</span>
            <span title={p.verificationNote ?? 'Not yet tested against the real CLI by Murmuration.'}>
              {p.verification === 'verified' ? <Badge tone="success">verified</Badge> : p.verification === 'partial' ? <Badge tone="info">partly verified</Badge> : <Badge tone="warn">unverified</Badge>}
            </span>
            {!p.config.enabled && <Badge>disabled</Badge>}
            {p.custom && <Badge tone="info">custom</Badge>}
          </div>
          <div className="mt-0.5 text-[12.5px]">
            <AuthLine p={p} />
          </div>
        </div>
        <Switch ariaLabel={`Use ${p.displayName}`} checked={p.config.enabled} onChange={(v) => void run('enable', () => rpc('providers.configure', { providerId: p.id, patch: { enabled: v } }))} />
      </div>

      <div className="flex-1 space-y-3 px-4 py-3 text-[12.5px]">
        <p className="text-muted">{p.description}</p>
        {installed && (
          <div className="grid grid-cols-[90px_1fr] gap-y-1 text-[12px]">
            <span className="text-faint">Version</span>
            <span>{p.install.version ?? '—'}</span>
            <span className="text-faint">Executable</span>
            <span className="truncate font-mono text-[11.5px]" title={p.install.path}>
              {p.install.path}
            </span>
            {p.auth.expiresAt && (
              <>
                <span className="text-faint">Login expires</span>
                <span>{new Date(p.auth.expiresAt).toLocaleDateString()}</span>
              </>
            )}
            {p.auth.checkedAt && (
              <>
                <span className="text-faint">Checked</span>
                <span>{timeAgo(p.auth.checkedAt)}</span>
              </>
            )}
          </div>
        )}
        {p.auth.detail && p.auth.state !== 'authenticated' && <p className="rounded-lg bg-panel-2 px-2.5 py-1.5 text-muted">{p.auth.detail}</p>}

        {installed && p.models.length > 0 && (
          <Field label="Default model">
            <Select className="w-full" value={p.config.model ?? ''} onChange={(e) => void run('model', () => rpc('providers.configure', { providerId: p.id, patch: { model: e.target.value || undefined } }), 'Default model saved')}>
              <option value="">Provider default{p.defaultModel ? ` (${p.defaultModel})` : ''}</option>
              {p.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </Select>
          </Field>
        )}

        {p.usage && p.usage.windows.length > 0 && (
          <div>
            <div className="mb-1 text-[11px] font-semibold tracking-wide text-faint uppercase">Usage ({p.usage.source})</div>
            {p.usage.windows.map((w) => (
              <div key={w.label} className="mb-1.5">
                <div className="flex justify-between text-[11.5px] text-muted">
                  <span>{w.label}</span>
                  <span>
                    {w.usedPercent}% used · {resetIn(w.resetsAt)}
                  </span>
                </div>
                <Meter value={w.usedPercent} />
              </div>
            ))}
            {p.usage.note && <div className="text-[11px] text-warn">{p.usage.note}</div>}
          </div>
        )}

        <div className="flex flex-wrap gap-1">
          {(Object.keys(CAP_LABEL) as (keyof ProviderCapabilities)[]).map((k) => (
            <span key={k} className={cn('rounded-md border px-1.5 py-0.5 text-[10.5px]', p.capabilities[k] ? 'border-accent/30 text-accent' : 'border-border text-faint line-through')}>
              {CAP_LABEL[k]}
            </span>
          ))}
        </div>
        {p.install.state === 'installed' && <AccountsSection p={p} />}
        {p.limitations.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-faint">
            {p.limitations.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-4 py-2.5">
        {!installed && p.install.installCommand && (
          <Button
            size="sm"
            variant="primary"
            icon={<Download className="size-3.5" />}
            loading={busy === 'install'}
            onClick={async () => {
              const ok = await window.alien.confirm({ title: `Install ${p.displayName}`, message: `Run the installer for ${p.displayName}?`, detail: p.install.installCommand!.join(' '), confirmLabel: 'Install' });
              if (ok) await run('install', async () => openTerminal((await rpc('providers.install', { providerId: p.id })).terminalId));
            }}
          >
            Install
          </Button>
        )}
        {installed && p.auth.canLogin && (
          <Button size="sm" variant={p.auth.state === 'authenticated' ? 'ghost' : 'primary'} icon={<LogIn className="size-3.5" />} loading={busy === 'login'} onClick={() => void run('login', async () => openTerminal((await rpc('providers.login', { providerId: p.id })).terminalId))}>
            {p.auth.state === 'authenticated' ? 'Re-authenticate' : 'Sign in'}
          </Button>
        )}
        {installed && p.auth.canLogout && p.auth.state === 'authenticated' && (
          <Button
            size="sm"
            variant="ghost"
            icon={<LogOut className="size-3.5" />}
            onClick={async () => {
              const ok = await window.alien.confirm({ title: `Sign out of ${p.displayName}`, message: `Sign out of ${p.displayName}?`, detail: 'This runs the CLI’s own sign-out. Other tools using this CLI are signed out too.', confirmLabel: 'Sign out', danger: true });
              if (ok) await run('logout', async () => openTerminal((await rpc('providers.logout', { providerId: p.id })).terminalId));
            }}
          >
            Sign out
          </Button>
        )}
        {installed && (
          <Button size="sm" variant="ghost" icon={<Stethoscope className="size-3.5" />} loading={busy === 'test'} onClick={() => void run('test', async () => {
            const r = await rpc('providers.test', { providerId: p.id });
            useApp.getState().notify(r.ok ? 'success' : 'error', `${p.displayName}: ${r.message}`);
          })}>
            Test connection
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} loading={busy === 'refresh'} onClick={() => void run('refresh', () => rpc('providers.refresh', { providerId: p.id }))}>
          Refresh
        </Button>
        <div className="flex-1" />
        {p.install.docsUrl && (
          <Button size="sm" variant="ghost" icon={<ExternalLink className="size-3.5" />} onClick={() => void window.alien.openExternal(p.install.docsUrl!)}>
            Docs
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<Settings2 className="size-3.5" />} onClick={() => setConfig(true)}>
          Settings
        </Button>
      </div>
      {config && <ProviderConfigDialog p={p} onClose={() => setConfig(false)} />}
    </Card>
  );
}

function ProviderConfigDialog({ p, onClose }: { p: ProviderInfo; onClose: () => void }) {
  const [binaryPath, setBinaryPath] = useState(p.config.binaryPath ?? '');
  const [extraArgs, setExtraArgs] = useState(p.config.extraArgs.join(' '));
  const [env, setEnv] = useState(Object.entries(p.config.env).map(([k, v]) => `${k}=${v}`).join('\n'));
  const [userMcp, setUserMcp] = useState(p.config.useUserMcpServers);
  const [apiKeyMode, setApiKeyMode] = useState(p.config.apiKeyMode);
  const [apiKey, setApiKey] = useState('');
  const save = async () => {
    const envObj = Object.fromEntries(
      env
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1)]),
    );
    const ok = await act(() =>
      rpc('providers.configure', {
        providerId: p.id,
        patch: { binaryPath: binaryPath || undefined, extraArgs: extraArgs.split(/\s+/).filter(Boolean), env: envObj, useUserMcpServers: userMcp, apiKeyMode },
      }),
    );
    if (apiKey) await act(() => rpc('providers.setApiKey', { providerId: p.id, apiKey }), 'API key stored in Windows Credential Manager');
    if (ok) {
      onClose();
      void rpc('providers.refresh', { providerId: p.id });
    }
  };
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title={`${p.displayName} settings`}
      footer={
        <>
          {p.custom && (
            <Button variant="danger" icon={<Trash2 className="size-3.5" />} onClick={() => void act(() => rpc('providers.removeCustom', { providerId: p.id }), 'Custom agent removed').then(onClose)}>
              Remove agent
            </Button>
          )}
          <div className="flex-1" />
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Executable path override" hint="Leave empty to detect automatically on PATH.">
          <Input value={binaryPath} onChange={(e) => setBinaryPath(e.target.value)} placeholder={p.install.path ?? ''} />
        </Field>
        <Field label="Extra command-line arguments" hint="Appended to every launch. Arguments that disable sandboxing or approvals are your responsibility.">
          <Input value={extraArgs} onChange={(e) => setExtraArgs(e.target.value)} />
        </Field>
        <Field label="Environment variables (KEY=value per line, non-secret)">
          <textarea className="h-20 w-full rounded-lg border border-border bg-bg-sunken p-2 font-mono text-[12px]" value={env} onChange={(e) => setEnv(e.target.value)} />
        </Field>
        <Switch checked={userMcp} onChange={setUserMcp} label="Also load my own MCP servers / plugins into agent runs" />
        <div className="rounded-xl border border-border p-3">
          <Switch checked={apiKeyMode} onChange={setApiKeyMode} label="Use an API key instead of my subscription sign-in" />
          <p className="mt-1.5 text-[11.5px] text-faint">Off by default. The key is stored in Windows Credential Manager and passed only to this provider’s process.</p>
          {apiKeyMode && (
            <div className="mt-2">
              <Field label="API key">
                <Input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="Leave empty to keep the stored key" />
              </Field>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

function AddCustomAgent({ onClose }: { onClose: () => void }) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('acp');
  const [login, setLogin] = useState('');
  return (
    <Modal
      open
      onOpenChange={(o) => !o && onClose()}
      title="Add an ACP-compatible agent"
      description="Any agent that speaks the Agent Client Protocol over stdio can join sessions. The command is run exactly as written — only add agents you trust."
      width="max-w-lg"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!id || !name || !command}
            onClick={() =>
              void act(
                () => rpc('providers.addCustom', { id, displayName: name, command, args: args.split(/\s+/).filter(Boolean), loginCommand: login ? login.split(/\s+/) : undefined }),
                'Agent added (disabled until you enable it)',
              ).then((r) => r && onClose())
            }
          >
            Add agent
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="Id">
          <Input value={id} onChange={(e) => setId(e.target.value.toLowerCase())} placeholder="qwen" />
        </Field>
        <Field label="Display name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Qwen Code" />
        </Field>
        <div className="col-span-2">
          <Field label="Command (name on PATH or absolute path)">
            <Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="qwen" />
          </Field>
        </div>
        <Field label="ACP arguments">
          <Input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="--acp" />
        </Field>
        <Field label="Sign-in arguments (optional)">
          <Input value={login} onChange={(e) => setLogin(e.target.value)} placeholder="auth login" />
        </Field>
      </div>
    </Modal>
  );
}

export function AgentsPage() {
  const providers = useApp((s) => s.providers);
  const [adding, setAdding] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const ordered = [...providers].filter((p) => !p.account).sort((a, b) => Number(b.install.state === 'installed') - Number(a.install.state === 'installed') || Number(a.id === 'mock') - Number(b.id === 'mock'));
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-6xl px-6 py-6">
        <div className="mb-5 flex items-end justify-between gap-4">
          <div>
            <h1 className="text-[20px] font-semibold">Agents</h1>
            <p className="mt-1 max-w-2xl text-[13px] text-muted">
              Murmuration drives each agent’s own CLI with your existing sign-in. Sign-in always happens through the provider’s official flow — the app never reads or stores provider credentials.
            </p>
          </div>
          <div className="flex gap-2">
            <Button icon={<KeyRound className="size-3.5" />} onClick={() => setAdding(true)}>
              <Plus className="size-3.5" /> Custom ACP agent
            </Button>
            <Button
              variant="primary"
              icon={<RefreshCw className="size-3.5" />}
              loading={refreshing}
              onClick={async () => {
                setRefreshing(true);
                await act(() => rpc('providers.refresh', {}));
                setRefreshing(false);
              }}
            >
              Detect all
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {ordered.map((p) => (
            <ProviderCard key={p.id} p={p} />
          ))}
        </div>
      </div>
      {adding && <AddCustomAgent onClose={() => setAdding(false)} />}
    </div>
  );
}
