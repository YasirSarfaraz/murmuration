import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, CircleAlert, Download, ExternalLink, Globe, KeyRound, Lock, Plug, Plus, Search, ShieldCheck, Trash2, Wrench } from 'lucide-react';
import type { RegisteredTool } from '@alien/shared';
import { BentoLabel, Roll } from '../components/bento';
import { Badge, Button, Field, Input, Modal, Select, Switch, Textarea } from '../components/ui';
import { cn, timeAgo } from '../lib/format';
import { rpc } from '../lib/rpc';
import { act, useApp } from '../store/app';

/**
 * Tool registry UI. Agents see enabled tools through list_tools / run_tool. Built-in git tools are read-only;
 * everything that executes code asks the user unless allowed. Nothing is installed without an explicit click, and
 * installs are pinned and isolated in the app's own folder.
 */

/** Splits a command line into argv, honouring double quotes (no shell semantics). */
function splitCommand(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  let any = false;
  for (const ch of line.trim()) {
    if (ch === '"') {
      quoted = !quoted;
      any = true;
    } else if (/\s/.test(ch) && !quoted) {
      if (any) out.push(cur);
      cur = '';
      any = false;
    } else {
      cur += ch;
      any = true;
    }
  }
  if (any) out.push(cur);
  return out;
}

function StatusLine({ t }: { t: RegisteredTool }) {
  if (t.installBlockedReason) return <span className="flex items-center gap-1 text-faint"><Lock className="size-3" /> Not installable here</span>;
  if ((t.install || t.pinAtInstall) && !t.installed) return <span className="text-faint">Not installed{t.pinAtInstall && !t.install ? ' · version chosen at install' : ''}</span>;
  if (!t.validation && t.kind !== 'builtin' && t.kind !== 'project_script') return <span className="text-warn">Installed · not validated</span>;
  if (t.validation && !t.validation.ok) return <span className="flex items-center gap-1 text-danger"><CircleAlert className="size-3" /> Validation failed</span>;
  return t.enabled ? <span className="flex items-center gap-1 text-success"><CheckCircle2 className="size-3" /> Enabled for agents</span> : <span className="text-muted">Ready · disabled</span>;
}

function ToolCard({ t, compact }: { t: RegisteredTool; compact?: boolean }) {
  const [busy, setBusy] = useState<string>();
  const needsValidation = t.kind === 'cli_anything' || t.kind === 'curated' || t.kind === 'custom';
  const canEnable = !needsValidation || (t.installed && t.validation?.ok === true);

  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    await act(fn, ok);
    setBusy(undefined);
  };

  const install = async () => {
    let spec = t.install?.spec;
    let pinned = t.source?.pinnedRevision;
    if (!spec && t.pinAtInstall) {
      // The recipe names no version: resolve the exact commit / release first, so the confirmation shows what runs.
      setBusy('install');
      const resolved = await act(() => rpc('tools.resolvePin', { toolId: t.id }));
      setBusy(undefined);
      if (!resolved?.install) return;
      spec = resolved.install.spec;
      pinned = resolved.source?.pinnedRevision;
    }
    if (!spec) return;
    const confirmed = await window.alien.confirm({
      title: `Install ${t.name}?`,
      message: `Murmuration will run: uv tool install --force ${spec}`,
      detail: [
        `Installed into the app's own tool folder (isolated; your global tools are not changed). Pinned to ${pinned ?? 'the listed version'}.`,
        t.pinAtInstall?.kind === 'git' ? `Third-party repository (${t.pinAtInstall.repo}), not maintained by CLI-Anything: pinned to the commit that is current now. Review its source before you install.` : '',
        t.source?.requires ? `Requires: ${t.source.requires}` : '',
        t.networkNote ?? '',
        'It is validated afterwards and stays disabled until you enable it.',
      ]
        .filter(Boolean)
        .join('\n\n'),
      confirmLabel: 'Install',
    });
    if (!confirmed) return;
    await run('install', async () => {
      const res = await rpc('tools.install', { toolId: t.id });
      if (res.terminalId) {
        useApp.getState().setActiveTerminal(res.terminalId);
        useApp.getState().setBottom(true, 'terminals');
      }
      return res;
    });
  };

  const toggle = async (enabled: boolean) => {
    if (enabled && t.network) {
      const ok = await window.alien.confirm({ title: `Enable ${t.name}?`, message: 'This tool may send data over the network.', detail: t.networkNote, confirmLabel: 'Enable' });
      if (!ok) return;
    }
    await run('enable', () => rpc('tools.setEnabled', { toolId: t.id, enabled }));
  };

  return (
    <div className={cn('card flex flex-col p-3.5', compact && 'p-3')} data-testid={`tool-${t.id}`}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold">{t.name}</span>
            {t.version && <span className="text-[11px] text-faint">v{t.version}</span>}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1">
            {t.readOnly && <Badge tone="success">read-only · no prompt</Badge>}
            {!t.readOnly && t.kind !== 'cli_anything' && <Badge>asks before running</Badge>}
            {t.network && (
              <Badge tone="warn">
                <Globe className="size-3" /> network
              </Badge>
            )}
            {t.source?.category && <Badge>{t.source.category}</Badge>}
          </div>
        </div>
        <Switch ariaLabel={`Enable ${t.name} for agents`} checked={t.enabled} disabled={!canEnable || busy !== undefined} onChange={(v) => void toggle(v)} />
      </div>
      <p className={cn('mt-2 text-[12px] leading-relaxed text-muted', compact && 'line-clamp-2')}>{t.description}</p>
      {t.source?.requires && <p className="mt-1 text-[11.5px] text-faint">Requires: {t.source.requires}</p>}
      <div className="mt-auto flex flex-wrap items-center gap-2 pt-3 text-[11.5px]">
        <StatusLine t={t} />
        <div className="ml-auto flex items-center gap-1">
          {(t.install || t.pinAtInstall) && (
            <Button size="xs" variant={t.installed ? 'ghost' : 'subtle'} loading={busy === 'install'} onClick={() => void install()}>
              <Download className="size-3" /> {t.installed ? 'Reinstall' : 'Install'}
            </Button>
          )}
          {needsValidation && (t.installed || (!t.install && !t.pinAtInstall)) && (
            <Button size="xs" variant="ghost" loading={busy === 'validate'} onClick={() => void run('validate', () => rpc('tools.validate', { toolId: t.id }))}>
              <ShieldCheck className="size-3" /> Validate
            </Button>
          )}
          {t.kind === 'custom' && (
            <Button size="xs" variant="ghost" aria-label={`Remove ${t.name}`} onClick={() => void run('remove', () => rpc('tools.remove', { toolId: t.id }), 'Tool removed').then(() => useApp.setState((s) => ({ tools: s.tools.filter((x) => x.id !== t.id) })))}>
              <Trash2 className="size-3" />
            </Button>
          )}
          {(t.source?.homepage || t.source?.sourceUrl) && (
            <button className="text-faint hover:text-fg" aria-label="Open source page" onClick={() => void window.alien.openExternal((t.source?.sourceUrl ?? t.source?.homepage)!)}>
              <ExternalLink className="size-3.5" />
            </button>
          )}
        </div>
      </div>
      {t.validation && <div className={cn('mt-1.5 truncate text-[11px]', t.validation.ok ? 'text-faint' : 'text-danger')} title={t.validation.message}>Checked {timeAgo(t.validation.checkedAt)}: {t.validation.message}</div>}
      {t.installBlockedReason && !compact && <div className="mt-1.5 text-[11px] text-faint">{t.installBlockedReason}</div>}
    </div>
  );
}

/** One MCP server: connection, validation, and the tools agents may use (each enabled individually). */
function McpServerCard({ t }: { t: RegisteredTool }) {
  const [busy, setBusy] = useState<string>();
  const mcp = t.mcp!;
  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    await act(fn, ok);
    setBusy(undefined);
  };
  return (
    <div className="card flex flex-col p-3.5" data-testid={`tool-${t.id}`}>
      <div className="flex items-start gap-2">
        <Plug className="mt-0.5 size-4 shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold">{t.name}</span>
            <Badge>{mcp.transport}</Badge>
            {t.network && (
              <Badge tone="warn">
                <Globe className="size-3" /> network
              </Badge>
            )}
          </div>
          <div className="mt-0.5 truncate font-mono text-[11px] text-faint" title={mcp.transport === 'stdio' ? [mcp.command, ...(mcp.args ?? [])].join(' ') : mcp.url}>
            {mcp.transport === 'stdio' ? [mcp.command, ...(mcp.args ?? [])].join(' ') : mcp.url}
          </div>
        </div>
        <Switch ariaLabel={`Enable ${t.name}`} checked={t.enabled} disabled={!t.validation?.ok || busy !== undefined} onChange={(v) => void run('enable', () => rpc('tools.setEnabled', { toolId: t.id, enabled: v }))} />
      </div>
      {t.description && <p className="mt-2 text-[12px] text-muted">{t.description}</p>}
      {(mcp.envNames.length > 0 || mcp.headerNames.length > 0) && (
        <p className="mt-1 text-[11px] text-faint">Secrets in Credential Manager: {[...mcp.envNames, ...mcp.headerNames].join(', ')}</p>
      )}
      {mcp.oauth && (
        <div className="mt-2 flex items-center gap-2 rounded-[10px] bg-panel-2 px-2.5 py-2 text-[12px]">
          <KeyRound className="size-3.5 shrink-0 text-muted" />
          <span className="min-w-0 flex-1 text-muted">{mcp.oauth.signedInAt ? `Signed in with OAuth · ${timeAgo(mcp.oauth.signedInAt)}` : 'Sign in on the server’s own page to connect.'}</span>
          {mcp.oauth.signedInAt ? (
            <Button size="xs" variant="ghost" loading={busy === 'signout'} onClick={() => void run('signout', () => rpc('tools.mcpSignOut', { toolId: t.id }), 'Signed out of the MCP server')}>
              Sign out
            </Button>
          ) : (
            <Button size="xs" variant="primary" loading={busy === 'signin'} onClick={() => void run('signin', () => rpc('tools.mcpSignIn', { toolId: t.id }), 'Signed in to the MCP server')}>
              Sign in
            </Button>
          )}
        </div>
      )}
      {t.validation?.ok && mcp.tools.length > 0 && (
        <ul className="mt-2.5 space-y-1" aria-label={`${t.name} tools`}>
          {mcp.tools.map((tool) => (
            <li key={tool.name} className="flex items-center gap-2 rounded-[8px] bg-panel-2 px-2 py-1.5">
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[11.5px] font-medium">{tool.name}</div>
                {tool.description && <div className="line-clamp-1 text-[11px] text-muted">{tool.description}</div>}
              </div>
              <Switch
                ariaLabel={`Let agents use ${tool.name}`}
                checked={mcp.enabledTools.includes(tool.name)}
                disabled={busy !== undefined}
                onChange={(v) => void run(`tool:${tool.name}`, () => rpc('tools.setMcpToolEnabled', { toolId: t.id, tool: tool.name, enabled: v }))}
              />
            </li>
          ))}
        </ul>
      )}
      <div className="mt-auto flex items-center gap-2 pt-3 text-[11.5px]">
        <StatusLine t={t} />
        <div className="ml-auto flex items-center gap-1">
          <Button size="xs" variant={t.validation?.ok ? 'ghost' : 'subtle'} loading={busy === 'validate'} onClick={() => void run('validate', () => rpc('tools.validate', { toolId: t.id }))}>
            <ShieldCheck className="size-3" /> {t.validation?.ok ? 'Re-check' : 'Connect & validate'}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            aria-label={`Remove ${t.name}`}
            onClick={async () => {
              const ok = await window.alien.confirm({ title: `Remove ${t.name}?`, message: 'The server and its stored secrets are removed from Murmuration.', confirmLabel: 'Remove', danger: true });
              if (ok) await run('remove', async () => {
                await rpc('tools.remove', { toolId: t.id });
                useApp.setState((s) => ({ tools: s.tools.filter((x) => x.id !== t.id) }));
              }, 'MCP server removed');
            }}
          >
            <Trash2 className="size-3" />
          </Button>
        </div>
      </div>
      {t.validation && <div className={cn('mt-1.5 truncate text-[11px]', t.validation.ok ? 'text-faint' : 'text-danger')} title={t.validation.message}>Checked {timeAgo(t.validation.checkedAt)}: {t.validation.message}</div>}
    </div>
  );
}

/** "NAME=value" lines → record (values are secrets: they go straight to Credential Manager). */
function parsePairs(text: string, sep: '=' | ':'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(sep);
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    if (key) out[key] = line.slice(i + 1).trim();
  }
  return out;
}

function AddMcpServer({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [command, setCommand] = useState('');
  const [url, setUrl] = useState('');
  const [secrets, setSecrets] = useState('');
  const [network, setNetwork] = useState(false);
  const [oauth, setOauth] = useState(false);
  const [saving, setSaving] = useState(false);
  const argv = splitCommand(command);
  const valid = /^[a-z][a-z0-9_-]{1,40}$/.test(name) && (transport === 'stdio' ? argv.length > 0 : /^https?:\/\//.test(url.trim()));
  const save = async () => {
    setSaving(true);
    const pairs = parsePairs(secrets, transport === 'stdio' ? '=' : ':');
    const t = await act(
      () =>
        rpc('tools.addMcpServer', {
          name,
          description: description.trim(),
          transport,
          command: transport === 'stdio' ? argv[0] : undefined,
          args: transport === 'stdio' ? argv.slice(1) : undefined,
          url: transport === 'http' ? url.trim() : undefined,
          env: transport === 'stdio' ? pairs : undefined,
          headers: transport === 'http' ? pairs : undefined,
          network: transport === 'http' || network,
          oauth: transport === 'http' && oauth ? true : undefined,
        }),
      transport === 'http' && oauth ? 'MCP server added — sign in to it next' : 'MCP server added — connect and validate it next',
    );
    setSaving(false);
    if (t) {
      useApp.setState((s) => ({ tools: [...s.tools.filter((x) => x.id !== t.id), t] }));
      onOpenChange(false);
      setName('');
      setDescription('');
      setCommand('');
      setUrl('');
      setSecrets('');
      setNetwork(false);
    }
  };
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Add an MCP server"
      description="Agents reach its tools through run_tool, one enabled tool at a time, with your approval."
      width="max-w-lg"
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" disabled={!valid} loading={saving} onClick={() => void save()}>
            Add server
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Name" hint="Lowercase letters, digits, - and _. Tools appear as mcp:<name>/<tool>.">
          <Input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="github" />
        </Field>
        <Field label="What it is for (shown to agents)">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Issues and pull requests of our repositories" />
        </Field>
        <div className="flex gap-1 rounded-[10px] bg-panel-2 p-1" role="radiogroup" aria-label="Transport">
          {(['stdio', 'http'] as const).map((tr) => (
            <button
              key={tr}
              role="radio"
              aria-checked={transport === tr}
              onClick={() => setTransport(tr)}
              className={cn('h-7 flex-1 rounded-[8px] text-[12px] transition-colors duration-150', transport === tr ? 'bg-panel font-semibold shadow-[var(--shadow-card)]' : 'text-muted')}
            >
              {tr === 'stdio' ? 'Local command (stdio)' : 'Remote URL (HTTP)'}
            </button>
          ))}
        </div>
        {transport === 'stdio' ? (
          <Field label="Command" hint={argv.length ? `argv: ${JSON.stringify(argv)}` : 'Executable and arguments; use "double quotes" for spaces.'}>
            <Input className="font-mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx -y @modelcontextprotocol/server-github" />
          </Field>
        ) : (
          <Field label="URL">
            <Input className="font-mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" />
          </Field>
        )}
        <Field label={transport === 'stdio' ? 'Secret environment variables (NAME=value per line)' : 'Secret headers (Name: value per line)'} hint="Stored in Windows Credential Manager; only the names are kept in the app.">
          <Textarea rows={2} className="font-mono text-[12px]" value={secrets} onChange={(e) => setSecrets(e.target.value)} placeholder={transport === 'stdio' ? 'GITHUB_TOKEN=…' : 'Authorization: Bearer …'} />
        </Field>
        {transport === 'stdio' && <Switch checked={network} onChange={setNetwork} label="This server uses the network" />}
        {transport === 'http' && (
          <div>
            <Switch checked={oauth} onChange={setOauth} label="Sign in with OAuth" />
            <p className="mt-1 text-[11.5px] text-faint">For servers that ask you to sign in on their own page (the MCP authorization flow). Your browser opens their sign-in; the tokens go to Credential Manager.</p>
          </div>
        )}
      </div>
    </Modal>
  );
}

function AddCustomTool({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [command, setCommand] = useState('');
  const [argsDescription, setArgsDescription] = useState('');
  const [network, setNetwork] = useState(false);
  const [saving, setSaving] = useState(false);
  const argv = splitCommand(command);
  const valid = /^[a-z][a-z0-9_-]{1,40}$/.test(name) && description.trim() && argv.length > 0;
  const save = async () => {
    setSaving(true);
    const t = await act(() => rpc('tools.addCustom', { name, description: description.trim(), command: argv, argsDescription: argsDescription.trim() || undefined, network }), 'Custom tool added — validate it, then enable it');
    setSaving(false);
    if (t) {
      useApp.setState((s) => ({ tools: [...s.tools.filter((x) => x.id !== t.id), t] }));
      onOpenChange(false);
      setName('');
      setDescription('');
      setCommand('');
      setArgsDescription('');
      setNetwork(false);
    }
  };
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Add a custom tool"
      description="A command agents can run through run_tool. Their arguments are appended to it as separate arguments — never through a shell."
      width="max-w-lg"
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" disabled={!valid} loading={saving} onClick={() => void save()}>
            Add tool
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Name" hint="Lowercase letters, digits, - and _. Agents call it as custom:<name>.">
          <Input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="lint" />
        </Field>
        <Field label="What it does (shown to agents)">
          <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Runs the linter on the given files." />
        </Field>
        <Field label="Command" hint={argv.length ? `argv: ${JSON.stringify(argv)}` : 'Executable and fixed arguments; use "double quotes" for spaces.'}>
          <Input className="font-mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx eslint --format json" />
        </Field>
        <Field label="Arguments (optional, shown to agents)">
          <Input value={argsDescription} onChange={(e) => setArgsDescription(e.target.value)} placeholder='{"argv": ["src/file.ts"]}' />
        </Field>
        <Switch checked={network} onChange={setNetwork} label="This tool uses the network" />
      </div>
    </Modal>
  );
}

/** Catalog and curated tools install with uv. If it is missing, offer the official winget package (after confirming). */
function UvMissing({ winget, onInstalled }: { winget: boolean; onInstalled: () => void }) {
  const [busy, setBusy] = useState(false);
  const install = async () => {
    const ok = await window.alien.confirm({
      title: 'Install uv?',
      message: 'Murmuration will open a terminal running: winget install --id astral-sh.uv -e',
      detail: 'uv (by Astral) installs each catalog tool in its own isolated environment. winget may ask you to accept its terms in that terminal.',
      confirmLabel: 'Install uv',
    });
    if (!ok) return;
    setBusy(true);
    const res = await act(() => rpc('tools.installUv', {}));
    setBusy(false);
    if (res) {
      useApp.getState().setActiveTerminal(res.terminalId);
      useApp.getState().setBottom(true, 'terminals');
      setTimeout(onInstalled, 30_000);
    }
  };
  return (
    <div className="mb-3 flex items-center gap-3 rounded-[12px] border border-warn/30 bg-warn-soft px-3 py-2.5 text-[12.5px]" role="status">
      <CircleAlert className="size-4 shrink-0 text-warn" />
      <span className="flex-1">Installing catalog tools needs <span className="font-semibold">uv</span>, which was not found on PATH.</span>
      {winget ? (
        <Button size="xs" variant="primary" loading={busy} onClick={() => void install()}>
          Install uv
        </Button>
      ) : (
        <Button size="xs" variant="subtle" onClick={() => void window.alien.openExternal('https://docs.astral.sh/uv/getting-started/installation/')}>
          How to install uv
        </Button>
      )}
    </div>
  );
}

export function ToolsPage() {
  const tools = useApp((s) => s.tools);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [adding, setAdding] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [uv, setUv] = useState<{ installed: boolean; winget: boolean }>();

  useEffect(() => {
    void rpc('tools.uvStatus', {}).then(setUv).catch(() => undefined);
    void act(() => rpc('tools.list', {})).then((t) => {
      if (t) useApp.setState({ tools: t });
      setLoaded(true);
    });
  }, []);

  const builtins = tools.filter((t) => t.kind === 'builtin' || t.kind === 'project_script');
  const curated = tools.filter((t) => t.kind === 'curated');
  const custom = tools.filter((t) => t.kind === 'custom');
  const mcpServers = tools.filter((t) => t.kind === 'mcp_server');
  const [addingMcp, setAddingMcp] = useState(false);
  const catalog = useMemo(() => tools.filter((t) => t.kind === 'cli_anything'), [tools]);
  const categories = useMemo(() => [...new Set(catalog.map((t) => t.source?.category).filter(Boolean) as string[])].sort(), [catalog]);
  const q = query.trim().toLowerCase();
  const shown = catalog
    .filter((t) => (!category || t.source?.category === category) && (!q || `${t.name} ${t.description} ${t.source?.requires ?? ''}`.toLowerCase().includes(q)))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || Number(b.installed) - Number(a.installed) || a.name.localeCompare(b.name));
  const enabledCount = tools.filter((t) => t.enabled).length;
  const revision = catalog.find((t) => t.source?.pinnedRevision && t.source.pinnedRevision.length > 20)?.source?.pinnedRevision;

  return (
    <div className="flex-1 overflow-y-auto" data-testid="tools-page">
      <div className="mx-auto max-w-[1180px] space-y-[10px] px-6 py-6">
        <div className="grid grid-cols-12 gap-[10px]">
          <section className="tray-dark bento-in col-span-5 p-5">
            <div className="bento-content">
              <div className="flex items-center gap-2 text-[12px] font-medium opacity-80">
                <Wrench className="size-3.5" /> Tool registry
              </div>
              <div className="numeral mt-3 text-[40px] leading-none font-semibold">
                <Roll value={enabledCount} />
                <span className="ml-2 text-[14px] font-medium opacity-60">enabled for agents</span>
              </div>
              <p className="mt-3 text-[12.5px] leading-relaxed opacity-70">Agents find enabled tools with list_tools and run them with run_tool, inside their own workspace. Anything that executes code asks you first unless you allow it for the session.</p>
            </div>
          </section>
          <section className="tray bento-in col-span-7 p-4" style={{ ['--d' as string]: '0.12s' }}>
            <div className="bento-content grid h-full grid-cols-3 gap-2">
              {[
                { label: 'Built-in', n: builtins.length, hint: 'git · tests · npm scripts' },
                { label: 'CLI-Anything', n: catalog.length, hint: revision ? `pinned @ ${revision.slice(0, 7)}` : 'catalog snapshot' },
                { label: 'Installed', n: tools.filter((t) => t.install && t.installed).length, hint: 'isolated, app folder' },
              ].map((s) => (
                <div key={s.label} className="card flex flex-col justify-between p-3">
                  <BentoLabel>{s.label}</BentoLabel>
                  <div className="numeral text-[24px] font-semibold">
                    <Roll value={s.n} />
                  </div>
                  <div className="truncate text-[11px] text-faint">{s.hint}</div>
                </div>
              ))}
            </div>
          </section>
        </div>

        <section className="tray p-4">
          <div className="mb-3 flex items-center">
            <BentoLabel>Built-in</BentoLabel>
          </div>
          <div className="grid grid-cols-3 gap-2">{builtins.map((t) => <ToolCard key={t.id} t={t} />)}</div>
        </section>

        <div className="grid grid-cols-12 gap-[10px]">
          <section className="tray col-span-5 p-4">
            <BentoLabel className="mb-3">Curated</BentoLabel>
            <div className="space-y-2">{curated.map((t) => <ToolCard key={t.id} t={t} />)}</div>
          </section>
          <section className="tray col-span-7 p-4">
            <div className="mb-3 flex items-center">
              <BentoLabel>Your custom tools</BentoLabel>
              <Button size="xs" variant="subtle" className="ml-auto" onClick={() => setAdding(true)}>
                <Plus className="size-3.5" /> Add tool
              </Button>
            </div>
            {custom.length === 0 ? (
              <div className="card p-4 text-[12px] text-muted">Wrap any command line tool (a linter, a code generator, a script) so every agent can use it the same way. New tools stay disabled until they pass validation.</div>
            ) : (
              <div className="grid grid-cols-2 gap-2">{custom.map((t) => <ToolCard key={t.id} t={t} />)}</div>
            )}
          </section>
        </div>

        <section className="tray p-4" aria-label="MCP servers">
          <div className="mb-3 flex items-center">
            <BentoLabel>MCP servers</BentoLabel>
            <span className="ml-2 text-[11px] text-faint">Connect once, share with every agent. Tools are enabled one by one; calls ask you first.</span>
            <Button size="xs" variant="subtle" className="ml-auto" onClick={() => setAddingMcp(true)}>
              <Plus className="size-3.5" /> Add server
            </Button>
          </div>
          {mcpServers.length === 0 ? (
            <div className="card p-4 text-[12px] text-muted">Add a Model Context Protocol server (a local command or an HTTP URL). Secrets such as tokens go to Windows Credential Manager, never into the app's files.</div>
          ) : (
            <div className="grid grid-cols-2 gap-2">{mcpServers.map((t) => <McpServerCard key={t.id} t={t} />)}</div>
          )}
        </section>

        <section className="tray p-4">
          {uv && !uv.installed && <UvMissing winget={uv.winget} onInstalled={() => void rpc('tools.uvStatus', {}).then(setUv)} />}
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <BentoLabel>CLI-Anything catalog</BentoLabel>
            <span className="text-[11px] text-faint">Apache-2.0 · snapshot of HKUDS/CLI-Anything{revision ? ` @ ${revision.slice(0, 7)}` : ''} · installs are pinned; cli-hub (which sends analytics) is never used</span>
            <div className="ml-auto flex items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-faint" />
                <Input className="h-7 w-[200px] pl-7 text-[12px]" placeholder="Search harnesses" value={query} onChange={(e) => setQuery(e.target.value)} />
              </div>
              <Select className="h-7 text-[12px]" value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category">
                <option value="">All categories</option>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          {!loaded ? (
            <div className="text-[12px] text-muted">Loading…</div>
          ) : (
            <div className="grid grid-cols-3 gap-2">
              {shown.map((t) => (
                <ToolCard key={t.id} t={t} compact />
              ))}
              {shown.length === 0 && <div className="col-span-3 text-[12px] text-muted">No harness matches.</div>}
            </div>
          )}
        </section>
      </div>
      <AddCustomTool open={adding} onOpenChange={setAdding} />
      <AddMcpServer open={addingMcp} onOpenChange={setAddingMcp} />
    </div>
  );
}
