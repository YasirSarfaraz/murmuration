import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { newId, nowIso, redactSecrets, truncateMiddle, type Project, type RegisteredTool } from '@alien/shared';
import catalog from '../../resources/cli-anything-registry.json' with { type: 'json' };
import type { Caller } from '../comms/collaboration.js';
import type { EventBus } from '../events/bus.js';
import type { ToolRegistryBridge } from '../mcp/server.js';
import type { Logger } from '../observability/logger.js';
import type { PermissionManager } from '../permissions/manager.js';
import type { Store } from '../persistence/store.js';
import type { CredentialStore } from '../platform/credentials.js';
import { buildChildEnv, IS_WINDOWS, resolveExecutable, runCommand } from '../platform/process.js';
import { freeLoopbackPort, MCP_OAUTH_PARTS, mcpOAuthKey } from './mcp-oauth.js';
import { mcpSecretKey, McpServerPool } from './mcp-servers.js';

/**
 * Tool registry: tools that agents can discover with `list_tools` and run with `run_tool`.
 *
 * - Built-in git tools only read the caller's workspace and run without a prompt.
 * - Everything that executes code (tests, npm scripts, CLI harnesses, custom commands) goes through the permission
 *   manager: the user approves it unless the agent's permission profile allow-lists the tool.
 * - Curated and CLI-Anything tools are never installed automatically. The user installs each one explicitly; it goes
 *   into an isolated uv tool directory owned by the app, pinned to a version/revision, and must pass validation
 *   before it can be enabled. The CLI-Anything package manager (cli-hub, which sends analytics) is never used.
 * - Nothing runs through a shell: arguments are passed as an argv array.
 */

export const CLI_ANYTHING_REVISION: string = catalog.revision;

interface CatalogEntry {
  name: string;
  display_name?: string;
  version?: string;
  description: string;
  requires?: string | null;
  homepage?: string | null;
  source_url?: string | null;
  install_cmd: string;
  entry_point: string;
  category?: string;
}

export const BUILTIN_TOOLS: RegisteredTool[] = [
  {
    id: 'builtin:git_status',
    kind: 'builtin',
    name: 'git status',
    description: 'Branch and changed files in your workspace (git status --short --branch).',
    argsDescription: '{}',
    enabled: true,
    readOnly: true,
    network: false,
    installed: true,
  },
  {
    id: 'builtin:git_diff',
    kind: 'builtin',
    name: 'git diff',
    description: 'Uncommitted changes in your workspace (untracked files are not included; see git status).',
    argsDescription: '{"stat"?: boolean, "staged"?: boolean, "path"?: "relative/path"}',
    enabled: true,
    readOnly: true,
    network: false,
    installed: true,
  },
  {
    id: 'builtin:git_log',
    kind: 'builtin',
    name: 'git log',
    description: 'Recent commits in your workspace, one line each.',
    argsDescription: '{"limit"?: number (1-100, default 20)}',
    enabled: true,
    readOnly: true,
    network: false,
    installed: true,
  },
  {
    id: 'builtin:run_tests',
    kind: 'builtin',
    name: 'Run project tests',
    description: "Runs the project's configured or detected test command in your workspace and records the result in the session. Executes project code, so the user approves it unless your profile allows it.",
    argsDescription: '{}',
    enabled: true,
    network: false,
    installed: true,
  },
  {
    id: 'project:npm_script',
    kind: 'project_script',
    name: 'npm scripts',
    description: 'Runs a script defined in package.json of your workspace (npm run <script>). Executes project code, so the user approves it unless your profile allows it.',
    argsDescription: '{"script": "lint", "args"?: ["--fix"]}',
    enabled: false,
    network: false,
    installed: true,
  },
];

export const CURATED_TOOLS: RegisteredTool[] = [
  {
    id: 'curated:graphify',
    kind: 'curated',
    name: 'graphify',
    description:
      'Turns the repository into a queryable knowledge graph (tree-sitter, deterministic). Typical use: {"argv": ["extract", "."]} once, then {"argv": ["query", "where is authentication handled?"]}.',
    argsDescription: '{"argv": ["subcommand", "..."]}',
    enabled: false,
    network: false,
    networkNote: 'Parses code locally; nothing leaves the machine. Its query log is opt-in.',
    installed: false,
    version: '0.9.128',
    install: { spec: 'graphifyy==0.9.128', entryPoint: 'graphify' },
    source: {
      homepage: 'https://github.com/Graphify-Labs/graphify',
      sourceUrl: 'https://github.com/Graphify-Labs/graphify',
      installCommand: 'uv tool install graphifyy==0.9.128',
      license: 'Apache-2.0 / MIT',
      pinnedRevision: '0.9.128',
    },
  },
];

const NETWORK_WORDS = /\b(api|apis|server|cloud|online|web|http|https|remote|service|services|instance|account|saas|upload|download)\b/;

export function catalogTools(): RegisteredTool[] {
  return (catalog.clis as CatalogEntry[]).map((c) => {
    const recipe = c.install_cmd.trim();
    const mono = /^pip install git\+https:\/\/github\.com\/HKUDS\/CLI-Anything\.git#subdirectory=([\w./-]+)$/.exec(recipe);
    const pypi = /^pip install ([A-Za-z0-9_.-]+)$/.exec(recipe);
    let install: RegisteredTool['install'];
    let pinnedRevision: string | undefined;
    if (mono) {
      install = { spec: `git+https://github.com/HKUDS/CLI-Anything.git@${CLI_ANYTHING_REVISION}#subdirectory=${mono[1]}`, entryPoint: c.entry_point };
      pinnedRevision = CLI_ANYTHING_REVISION;
    } else if (pypi && c.version) {
      install = { spec: `${pypi[1]}==${c.version}`, entryPoint: c.entry_point };
      pinnedRevision = c.version;
    }
    // No fixed version in the recipe: resolved to an exact commit / release at install time (shown before installing).
    const thirdPartyGit = !mono && /^pip install git\+(https:\/\/github\.com\/[\w.-]+\/[\w.-]+?)(?:\.git)?(?:#subdirectory=([\w./-]+))?$/.exec(recipe);
    const pinAtInstall: RegisteredTool['pinAtInstall'] = install
      ? undefined
      : thirdPartyGit
        ? { kind: 'git', repo: thirdPartyGit[1]!, subdirectory: thirdPartyGit[2], entryPoint: c.entry_point }
        : pypi
          ? { kind: 'pypi', name: pypi[1]!, entryPoint: c.entry_point }
          : undefined;
    const network = NETWORK_WORDS.test(`${c.description} ${c.requires ?? ''}`.toLowerCase());
    return {
      id: `cli-anything:${c.name}`,
      kind: 'cli_anything' as const,
      name: c.display_name ?? c.name,
      description: c.description,
      argsDescription: '{"argv": ["subcommand", "--option", "value"], "json"?: true}. The harness is called with --json unless "json" is false. Start with {"argv": ["--help"]}.',
      enabled: false,
      network,
      networkNote: network
        ? 'Its description mentions a server or online service: data you pass to it may leave this machine.'
        : 'Network behaviour has not been verified by Murmuration. Review the harness source before enabling it.',
      installed: false,
      version: c.version,
      install,
      pinAtInstall,
      installBlockedReason:
        install || pinAtInstall
          ? undefined
          : 'Its install recipe runs shell commands or needs a build toolchain (npm link, cargo), so Murmuration will not run it. If you trust the source, install it yourself and add it as a custom tool.',
      source: {
        homepage: c.homepage ?? undefined,
        sourceUrl: c.source_url ?? 'https://github.com/HKUDS/CLI-Anything',
        installCommand: install ? `uv tool install "${install.spec}"` : recipe,
        category: c.category,
        requires: c.requires ?? undefined,
        license: 'Apache-2.0 (CLI-Anything)',
        pinnedRevision,
      },
    };
  });
}

export class ToolError extends Error {}

export interface ToolRegistryDeps {
  store: Store;
  bus: EventBus;
  log: Logger;
  permissions: PermissionManager;
  /** App-owned directory for isolated tool installs. */
  toolsDir: string;
  testCommand: (project: Project) => string | undefined;
  /** Runs a verification command and records it in the timeline (shared with "Run tests"). */
  verify: (sessionId: string, cwd: string, command: string) => Promise<{ passed: boolean; exitCode: number | null; output: string }>;
  /** Secret values for MCP servers (environment variables, HTTP headers) live here, never in the database. */
  credentials?: CredentialStore;
}

export interface McpServerInput {
  name: string;
  description: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  network: boolean;
  oauth?: boolean;
}

const MAX_ARGS = 64;
const MAX_ARG_LEN = 4000;
const RUN_TIMEOUT_MS = 10 * 60_000;

export class ToolRegistry implements ToolRegistryBridge {
  private readonly mcpPool: McpServerPool;

  constructor(private readonly deps: ToolRegistryDeps) {
    this.mcpPool = new McpServerPool((serverId, kind, name) => deps.credentials?.get(mcpSecretKey(serverId, kind, name)), deps.log, deps.credentials);
  }

  async dispose(): Promise<void> {
    await this.mcpPool.closeAll();
  }

  // ───────────────────────────── external MCP servers ─────────────────────────────

  /**
   * OAuth sign-in to a remote MCP server, started by the user: the server's sign-in page opens in their browser
   * (`tool.oauth` event), the code comes back to a loopback port, and the tokens go to Credential Manager.
   */
  async signInMcp(id: string): Promise<RegisteredTool> {
    let t = this.get(id);
    if (!t.mcp?.oauth) throw new ToolError(`${t.name} is not set up for OAuth sign-in.`);
    const open = (url: URL) => {
      const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (url.protocol !== 'https:' && !loopback) throw new Error('The server asked to open a sign-in page that is not https; refused.');
      this.deps.bus.emit({ type: 'tool.oauth', toolId: id, url: url.toString() });
    };
    try {
      await this.mcpPool.signIn(id, t.mcp, open);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw new ToolError((err as Error).message);
      // The registered redirect port is taken: register again on a free one.
      for (const part of MCP_OAUTH_PARTS) this.deps.credentials?.delete(mcpOAuthKey(id, part));
      t = { ...t, mcp: { ...t.mcp, oauth: { port: await freeLoopbackPort() } } };
      this.deps.store.upsertTool(t);
      try {
        await this.mcpPool.signIn(id, t.mcp!, open);
      } catch (retry) {
        throw new ToolError((retry as Error).message);
      }
    }
    const signed = { ...t, mcp: { ...t.mcp!, oauth: { ...t.mcp!.oauth!, signedInAt: nowIso() } } };
    this.deps.store.upsertTool(signed);
    this.deps.store.audit('user', 'tool.mcp.sign_in', id);
    return this.validateMcp(signed);
  }

  /** Forgets the OAuth sign-in (tokens and registration are deleted from Credential Manager). */
  async signOutMcp(id: string): Promise<RegisteredTool> {
    const t = this.get(id);
    if (!t.mcp?.oauth) throw new ToolError(`${t.name} has no OAuth sign-in.`);
    await this.mcpPool.close(id);
    for (const part of MCP_OAUTH_PARTS) this.deps.credentials?.delete(mcpOAuthKey(id, part));
    const next: RegisteredTool = { ...t, enabled: false, validation: undefined, mcp: { ...t.mcp, oauth: { port: t.mcp.oauth.port } } };
    this.deps.store.upsertTool(next);
    this.deps.store.audit('user', 'tool.mcp.sign_out', id);
    return this.emitUpdated(next);
  }

  /** Registers an MCP server (stdio command or HTTP URL). Disabled until validated; tools are enabled one by one. */
  async addMcpServer(input: McpServerInput): Promise<RegisteredTool> {
    const id = `mcp:${input.name}`;
    if (input.oauth && input.transport !== 'http') throw new ToolError('OAuth sign-in is only for remote (HTTP) MCP servers.');
    if (input.oauth && !this.deps.credentials) throw new ToolError('Secret storage is not available, so a sign-in could not be kept.');
    if (this.deps.store.getTool(id)) throw new ToolError(`An MCP server named “${input.name}” already exists.`);
    if (input.transport === 'stdio' && !input.command?.trim()) throw new ToolError('A stdio MCP server needs a command.');
    if (input.transport === 'http') {
      let url: URL;
      try {
        url = new URL(input.url ?? '');
      } catch {
        throw new ToolError('Enter a valid http(s) URL for the MCP server.');
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ToolError('Only http and https MCP servers are supported.');
      // Secret headers must not cross the network unencrypted: plain http only for a server on this machine.
      if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
        throw new ToolError('Remote MCP servers must use https. Plain http is allowed only for localhost.');
      }
      if (url.username || url.password) throw new ToolError('Put credentials in a header, not in the URL.');
    }
    if ((Object.keys(input.env ?? {}).length || Object.keys(input.headers ?? {}).length) && !this.deps.credentials) {
      throw new ToolError('Secret storage is not available, so secret values cannot be saved.');
    }
    for (const [name, value] of Object.entries(input.env ?? {})) this.deps.credentials!.set(mcpSecretKey(id, 'env', name), value);
    for (const [name, value] of Object.entries(input.headers ?? {})) this.deps.credentials!.set(mcpSecretKey(id, 'header', name), value);
    const http = input.transport === 'http';
    const t: RegisteredTool = {
      id,
      kind: 'mcp_server',
      name: input.name,
      description: input.description,
      argsDescription: 'Each enabled tool is listed separately as mcp:<server>/<tool> with its JSON schema.',
      enabled: false,
      network: http || input.network,
      networkNote: http ? 'Remote MCP server: arguments you send to it leave this machine.' : input.network ? 'Marked by you as using the network.' : undefined,
      installed: true,
      mcp: {
        transport: input.transport,
        command: input.command?.trim(),
        args: input.args ?? [],
        url: input.url,
        envNames: Object.keys(input.env ?? {}),
        headerNames: Object.keys(input.headers ?? {}),
        tools: [],
        enabledTools: [],
        ...(input.oauth ? { oauth: { port: await freeLoopbackPort() } } : {}),
      },
    };
    this.deps.store.upsertTool(t);
    this.deps.store.audit('user', 'tool.add_mcp_server', id, { transport: input.transport, command: input.command, url: input.url, envNames: t.mcp!.envNames, headerNames: t.mcp!.headerNames });
    return this.emitUpdated(t);
  }

  /** Enable or disable one tool of a validated MCP server. */
  setMcpToolEnabled(id: string, tool: string, enabled: boolean): RegisteredTool {
    const t = this.get(id);
    if (!t.mcp) throw new ToolError('Not an MCP server.');
    if (!t.validation?.ok) throw new ToolError('Validate the server first.');
    if (!t.mcp.tools.some((x) => x.name === tool)) throw new ToolError(`The server does not offer a tool named “${tool}”.`);
    const set = new Set(t.mcp.enabledTools);
    if (enabled) set.add(tool);
    else set.delete(tool);
    const next = { ...t, mcp: { ...t.mcp, enabledTools: [...set] } };
    this.deps.store.upsertTool(next);
    this.deps.store.audit('user', enabled ? 'tool.mcp_tool.enable' : 'tool.mcp_tool.disable', `${id}/${tool}`);
    return this.emitUpdated(next);
  }

  get uvToolDir(): string {
    return join(this.deps.toolsDir, 'uv');
  }

  get binDir(): string {
    return join(this.deps.toolsDir, 'bin');
  }

  /** Environment that makes `uv tool` install into the app's own directories (never the user's global tools). */
  uvEnv(): Record<string, string> {
    return { UV_TOOL_DIR: this.uvToolDir, UV_TOOL_BIN_DIR: this.binDir, UV_NO_CONFIG: '1' };
  }

  /** Seed built-ins, curated tools and the catalog; keeps the user's enable/validation state for existing rows. */
  seed(): void {
    const existing = new Map(this.deps.store.listTools().map((t) => [t.id, t]));
    for (const t of [...BUILTIN_TOOLS, ...CURATED_TOOLS, ...catalogTools()]) {
      const prev = existing.get(t.id);
      // Keep a pin resolved at install time (the catalog itself has none for these entries).
      const resolved = t.pinAtInstall && prev?.install ? { install: prev.install, source: prev.source } : {};
      this.deps.store.upsertTool({
        ...t,
        ...resolved,
        enabled: prev ? prev.enabled : t.enabled,
        validation: prev?.validation,
        installed: t.kind === 'builtin' || t.kind === 'project_script' ? true : this.entryPointPath(t) !== undefined,
      });
    }
  }

  list(): RegisteredTool[] {
    return this.deps.store.listTools().map((t) => (t.install ? { ...t, installed: this.entryPointPath(t) !== undefined } : t));
  }

  get(id: string): RegisteredTool {
    const t = this.deps.store.getTool(id);
    if (!t) throw new ToolError(`Unknown tool “${id}”`);
    return t.install ? { ...t, installed: this.entryPointPath(t) !== undefined } : t;
  }

  private entryPointPath(t: RegisteredTool): string | undefined {
    if (!t.install) return undefined;
    for (const ext of IS_WINDOWS ? ['.exe', '.cmd', ''] : ['']) {
      const p = join(this.binDir, t.install.entryPoint + ext);
      if (existsSync(p)) return p;
    }
    return undefined;
  }

  private emitUpdated(t: RegisteredTool): RegisteredTool {
    this.deps.bus.emit({ type: 'tool.updated', tool: t });
    return t;
  }

  setEnabled(id: string, enabled: boolean): RegisteredTool {
    const t = this.get(id);
    if (enabled && (t.kind === 'cli_anything' || t.kind === 'curated' || t.kind === 'custom' || t.kind === 'mcp_server')) {
      if (t.install && !t.installed) throw new ToolError(`${t.name} is not installed yet.`);
      if (!t.validation?.ok) throw new ToolError(`${t.name} must pass validation before it can be enabled.`);
    }
    const next = { ...t, enabled };
    this.deps.store.upsertTool(next);
    this.deps.store.audit('user', enabled ? 'tool.enable' : 'tool.disable', id);
    return this.emitUpdated(next);
  }

  addCustom(input: { name: string; description: string; command: string[]; argsDescription?: string; network: boolean }): RegisteredTool {
    const id = `custom:${input.name}`;
    if (this.deps.store.getTool(id)) throw new ToolError(`A custom tool named “${input.name}” already exists.`);
    for (const part of input.command) if (part.includes('\0')) throw new ToolError('Command contains an invalid character.');
    const t: RegisteredTool = {
      id,
      kind: 'custom',
      name: input.name,
      description: input.description,
      command: input.command,
      argsDescription: input.argsDescription ?? '{"argv": ["extra", "arguments"]}',
      enabled: false,
      network: input.network,
      networkNote: input.network ? 'Marked by you as using the network.' : undefined,
      installed: true,
    };
    this.deps.store.upsertTool(t);
    this.deps.store.audit('user', 'tool.add_custom', id, { command: input.command });
    return this.emitUpdated(t);
  }

  remove(id: string): void {
    const t = this.get(id);
    if (t.kind !== 'custom' && t.kind !== 'mcp_server') throw new ToolError('Only custom tools and MCP servers can be removed. Disable other tools instead.');
    if (t.mcp) {
      void this.mcpPool.close(id);
      for (const name of t.mcp.envNames) this.deps.credentials?.delete(mcpSecretKey(id, 'env', name));
      for (const name of t.mcp.headerNames) this.deps.credentials?.delete(mcpSecretKey(id, 'header', name));
      for (const part of MCP_OAUTH_PARTS) this.deps.credentials?.delete(mcpOAuthKey(id, part));
    }
    this.deps.store.deleteTool(id);
    this.deps.store.audit('user', 'tool.remove', id);
  }

  /**
   * Resolves the exact version for an entry whose recipe has none: the current commit of its git repository
   * (`git ls-remote`) or the latest PyPI release. The result is stored and shown to the user before installing.
   */
  async resolvePin(id: string, lookup: { gitHead: (repo: string) => Promise<string>; pypiLatest: (name: string) => Promise<string> }): Promise<RegisteredTool> {
    const t = this.get(id);
    const pin = t.pinAtInstall;
    if (!pin) throw new ToolError(`${t.name} does not need a pin.`);
    let spec: string;
    let revision: string;
    if (pin.kind === 'git') {
      revision = await lookup.gitHead(pin.repo);
      if (!/^[0-9a-f]{40}$/.test(revision)) throw new ToolError(`Could not resolve a commit for ${pin.repo}.`);
      spec = `git+${pin.repo}.git@${revision}${pin.subdirectory ? `#subdirectory=${pin.subdirectory}` : ''}`;
    } else {
      revision = await lookup.pypiLatest(pin.name);
      if (!/^[0-9A-Za-z.+!-]{1,40}$/.test(revision)) throw new ToolError(`Could not resolve a release of ${pin.name}.`);
      spec = `${pin.name}==${revision}`;
    }
    const next: RegisteredTool = {
      ...t,
      install: { spec, entryPoint: pin.entryPoint },
      source: { ...t.source!, pinnedRevision: revision, installCommand: `uv tool install "${spec}"` },
    };
    this.deps.store.upsertTool(next);
    this.deps.store.audit('user', 'tool.pin', id, { spec });
    return this.emitUpdated(next);
  }

  /** The exact command line used to install a tool (shown to the user before they approve it). */
  installCommand(id: string): { tool: RegisteredTool; command: string; args: string[] } {
    const t = this.get(id);
    if (!t.install) throw new ToolError(t.installBlockedReason ?? `${t.name} has no pinned install recipe.`);
    return { tool: t, command: 'uv', args: ['tool', 'install', '--force', t.install.spec] };
  }

  /** Checks that the tool resolves and answers --help; records the result (required before enabling). */
  async validate(id: string): Promise<RegisteredTool> {
    const t = this.get(id);
    if (t.mcp) return this.validateMcp(t);
    let ok = false;
    let message = '';
    try {
      const exe = await this.executableFor(t);
      if (!exe) {
        message = t.install ? 'Not installed (entry point not found in the app tool directory).' : `Executable “${t.command?.[0] ?? '?'}” was not found on PATH.`;
      } else if (t.kind === 'builtin' || t.kind === 'project_script') {
        ok = true;
        message = 'Built-in.';
      } else {
        const args = t.kind === 'custom' ? [...(t.command ?? []).slice(1), '--help'] : ['--help'];
        const env = await buildChildEnv({ ...this.uvEnv(), PYTHONIOENCODING: 'utf-8', NO_COLOR: '1' });
        const res = await runCommand(exe, args, { timeoutMs: 30_000, env, maxOutputBytes: 256 * 1024 });
        const out = `${res.stdout}\n${res.stderr}`.trim();
        ok = res.code === 0 && !res.timedOut;
        message = ok ? `Responds to --help (${truncateMiddle(out.split('\n')[0] ?? '', 120)})` : `--help failed (exit ${res.code ?? 'timeout'}): ${truncateMiddle(out, 300)}`;
      }
    } catch (err) {
      message = (err as Error).message;
    }
    const next = { ...t, validation: { ok, checkedAt: nowIso(), message }, enabled: ok ? t.enabled : false };
    this.deps.store.upsertTool(next);
    this.deps.store.audit('user', 'tool.validate', id, { ok, message });
    return this.emitUpdated(next);
  }

  /** Connects to the MCP server and records the tools it offers; enabled tools that disappeared are dropped. */
  private async validateMcp(t: RegisteredTool): Promise<RegisteredTool> {
    const mcp = t.mcp!;
    let ok = false;
    let message: string;
    let tools = mcp.tools;
    try {
      tools = await this.mcpPool.listTools(t.id, mcp);
      ok = true;
      message = tools.length ? `${tools.length} tool${tools.length === 1 ? '' : 's'}: ${truncateMiddle(tools.map((x) => x.name).join(', '), 200)}` : 'Connected, but the server offers no tools.';
    } catch (err) {
      message = (err as Error).message;
    }
    const names = new Set(tools.map((x) => x.name));
    const next: RegisteredTool = {
      ...t,
      enabled: ok ? t.enabled : false,
      validation: { ok, checkedAt: nowIso(), message },
      mcp: { ...mcp, tools, enabledTools: mcp.enabledTools.filter((n) => names.has(n)) },
    };
    this.deps.store.upsertTool(next);
    this.deps.store.audit('user', 'tool.validate', t.id, { ok, message });
    return this.emitUpdated(next);
  }

  private async executableFor(t: RegisteredTool): Promise<string | undefined> {
    if (t.kind === 'builtin' || t.kind === 'project_script') return (await resolveExecutable([t.id === 'project:npm_script' ? 'npm' : 'git'])) ?? undefined;
    if (t.install) return this.entryPointPath(t);
    const first = t.command?.[0];
    if (!first) return undefined;
    if (existsSync(first) && statSync(first).isFile()) return first;
    return (await resolveExecutable([first])) ?? undefined;
  }

  // ───────────────────────────── agent bridge (MCP) ─────────────────────────────

  private allowedFor(caller: Caller): RegisteredTool[] {
    const participant = this.deps.store.getParticipant(caller.sessionId, caller.participantId);
    if (!participant) return [];
    // Tools that use the network are hidden from agents whose network policy is "deny".
    return this.list().filter((t) => t.enabled && !(t.network && participant.permissions.network === 'deny'));
  }

  listForAgent(caller: Caller): Promise<{ id: string; name: string; description: string; args?: string }[]> {
    const out: { id: string; name: string; description: string; args?: string }[] = [];
    for (const t of this.allowedFor(caller)) {
      if (t.mcp) {
        // Each enabled tool of an MCP server is its own entry, with the server's argument schema.
        for (const tool of t.mcp.tools.filter((x) => t.mcp!.enabledTools.includes(x.name))) {
          out.push({
            id: `${t.id}/${tool.name}`,
            name: `${t.name} · ${tool.name}`,
            description: `${tool.description ?? 'MCP tool'} (from MCP server “${t.name}”; asks the user unless allowed)${t.network ? ' Uses the network.' : ''}`,
            args: tool.inputSchema ? truncateMiddle(JSON.stringify(tool.inputSchema), 1500) : undefined,
          });
        }
        continue;
      }
      out.push({
        id: t.id,
        name: t.name,
        description: `${t.description}${t.readOnly ? ' (read-only, no approval needed)' : ' (asks the user unless allowed)'}${t.network ? ' Uses the network.' : ''}`,
        args: t.argsDescription,
      });
    }
    return Promise.resolve(out);
  }

  /** run_tool for "mcp:<server>/<tool>": approval, then a call over the pooled connection, recorded like other tools. */
  private async runMcpTool(caller: Caller, serverId: string, toolName: string, args: Record<string, unknown>): Promise<{ ok: boolean; output: string }> {
    const server = this.allowedFor(caller).find((t) => t.id === serverId && t.mcp);
    if (!server?.mcp || !server.validation?.ok || !server.mcp.enabledTools.includes(toolName)) {
      return { ok: false, output: `Tool “${serverId}/${toolName}” is not available. Call list_tools to see the enabled tools.` };
    }
    const session = this.deps.store.getSession(caller.sessionId);
    const participant = this.deps.store.getParticipant(caller.sessionId, caller.participantId);
    if (!session || !participant) return { ok: false, output: 'Session not found.' };
    const cwd = existsSync(caller.workspaceKey) ? caller.workspaceKey : (this.deps.store.getProject(session.projectId)?.path ?? caller.workspaceKey);
    const display = `${server.name}.${toolName}(${truncateMiddle(JSON.stringify(args), 400)})`;
    const decision = await this.deps.permissions.decide(
      { session, participant, cwd, writableRoots: [cwd], readableRoots: [cwd] },
      {
        kind: 'tool',
        toolName: `${serverId}/${toolName}`,
        title: `Run ${server.name} · ${toolName}`,
        details: `${display}${server.network ? '\nThis MCP server may send data over the network.' : ''}`,
        command: display,
        paths: [],
        risk: server.network ? 'high' : 'medium',
        sessionScopeAvailable: true,
      },
    );
    if (decision.behavior !== 'allow') return { ok: false, output: `The user did not allow running ${server.name} · ${toolName}.${decision.message ? ` ${decision.message}` : ''}` };
    const itemId = newId('tl');
    const title = `${server.name} · ${toolName}`;
    const started = this.deps.store.appendTimeline({
      sessionId: session.id,
      kind: 'tool',
      actor: participant.id,
      data: { kind: 'tool', toolName: title, title, toolKind: 'mcp', status: 'running', input: truncateMiddle(JSON.stringify(args, null, 2), 4000), nativeId: itemId },
    });
    this.deps.bus.emit({ type: 'timeline.upsert', item: started });
    const res = await this.mcpPool.callTool(serverId, server.mcp, toolName, args, RUN_TIMEOUT_MS);
    const done = this.deps.store.updateTimelineData(started.id, {
      kind: 'tool',
      toolName: title,
      title,
      toolKind: 'mcp',
      status: res.ok ? 'completed' : 'failed',
      input: truncateMiddle(JSON.stringify(args, null, 2), 4000),
      output: truncateMiddle(res.output, 4000),
      nativeId: itemId,
    });
    if (done) this.deps.bus.emit({ type: 'timeline.upsert', item: done });
    this.deps.store.audit(participant.id, 'tool.run', `${serverId}/${toolName}`, { ok: res.ok });
    return res;
  }

  async runForAgent(caller: Caller, toolId: string, args: Record<string, unknown>): Promise<{ ok: boolean; output: string }> {
    const mcpMatch = /^(mcp:[A-Za-z0-9_-]+)\/(.+)$/.exec(toolId);
    if (mcpMatch) return this.runMcpTool(caller, mcpMatch[1]!, mcpMatch[2]!, args);
    const tool = this.allowedFor(caller).find((t) => t.id === toolId);
    if (!tool) return { ok: false, output: `Tool “${toolId}” is not available. Call list_tools to see the enabled tools.` };
    const session = this.deps.store.getSession(caller.sessionId);
    const participant = this.deps.store.getParticipant(caller.sessionId, caller.participantId);
    if (!session || !participant) return { ok: false, output: 'Session not found.' };
    const project = this.deps.store.getProject(session.projectId);
    // The MCP token is bound to the agent's workspace (project checkout or task worktree); tools run there.
    const cwd = existsSync(caller.workspaceKey) ? caller.workspaceKey : project?.path;
    if (!cwd || !project) return { ok: false, output: 'Workspace not found.' };

    let plan: { exe: string; argv: string[]; display: string; network: boolean } | { special: 'tests' };
    try {
      plan = await this.plan(tool, args, cwd, project);
    } catch (err) {
      return { ok: false, output: (err as Error).message };
    }

    const display = 'special' in plan ? `run tests (${this.deps.testCommand(project) ?? 'no test command'})` : plan.display;
    if (!tool.readOnly) {
      const decision = await this.deps.permissions.decide(
        { session, participant, cwd, writableRoots: [cwd], readableRoots: [cwd] },
        {
          kind: 'tool',
          toolName: tool.id,
          title: `Run ${tool.name}`,
          details: `${display}\nin ${cwd}${tool.network ? '\nThis tool may use the network.' : ''}`,
          command: display,
          paths: [cwd],
          risk: tool.network ? 'high' : 'medium',
          sessionScopeAvailable: true,
        },
      );
      if (decision.behavior !== 'allow') return { ok: false, output: `The user did not allow running ${tool.name}.${decision.message ? ` ${decision.message}` : ''}` };
    }

    if ('special' in plan) {
      const command = this.deps.testCommand(project);
      if (!command) return { ok: false, output: 'No test command is configured or detected for this project.' };
      const r = await this.deps.verify(session.id, cwd, command);
      return { ok: r.passed, output: `${command} → ${r.passed ? 'PASSED' : `FAILED (exit ${r.exitCode})`}\n${truncateMiddle(r.output, 12_000)}` };
    }

    const itemId = newId('tl');
    const started = this.deps.store.appendTimeline({
      sessionId: session.id,
      kind: 'tool',
      actor: participant.id,
      data: { kind: 'tool', toolName: tool.name, title: `${tool.name}: ${truncateMiddle(plan.display, 120)}`, toolKind: 'execute', status: 'running', input: plan.display, nativeId: itemId },
    });
    this.deps.bus.emit({ type: 'timeline.upsert', item: started });
    const env = await buildChildEnv({ ...(tool.install ? this.uvEnv() : {}), PYTHONIOENCODING: 'utf-8', NO_COLOR: '1', FORCE_COLOR: '0', CI: '1' });
    const res = await runCommand(plan.exe, plan.argv, { cwd, env, timeoutMs: RUN_TIMEOUT_MS, maxOutputBytes: 2 * 1024 * 1024 }).catch((err: Error) => ({
      code: null,
      stdout: '',
      stderr: err.message,
      timedOut: false,
      durationMs: 0,
    }));
    const ok = res.code === 0 && !res.timedOut;
    const output = redactSecrets(truncateMiddle(`${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`.trim(), 20_000)) || '(no output)';
    const done = this.deps.store.updateTimelineData(started.id, {
      kind: 'tool',
      toolName: tool.name,
      title: `${tool.name}: ${truncateMiddle(plan.display, 120)}`,
      toolKind: 'execute',
      status: ok ? 'completed' : 'failed',
      input: plan.display,
      output: truncateMiddle(output, 4000),
      nativeId: itemId,
    });
    if (done) this.deps.bus.emit({ type: 'timeline.upsert', item: done });
    this.deps.store.audit(participant.id, 'tool.run', tool.id, { argv: plan.argv, exitCode: res.code, cwd });
    return { ok, output: ok ? output : `Exit ${res.code ?? (res.timedOut ? 'timeout' : '?')}\n${output}` };
  }

  /** Turns validated agent arguments into an argv for the tool (no shell involved). */
  private async plan(tool: RegisteredTool, args: Record<string, unknown>, cwd: string, project: Project): Promise<{ exe: string; argv: string[]; display: string; network: boolean } | { special: 'tests' }> {
    const strings = (v: unknown, label: string): string[] => {
      if (v === undefined) return [];
      if (!Array.isArray(v) || v.length > MAX_ARGS) throw new ToolError(`“${label}” must be an array of at most ${MAX_ARGS} strings.`);
      return v.map((x) => {
        if (typeof x !== 'string' && typeof x !== 'number') throw new ToolError(`“${label}” must contain strings.`);
        const s = String(x);
        if (s.length > MAX_ARG_LEN || s.includes('\0')) throw new ToolError(`An argument in “${label}” is too long or contains invalid characters.`);
        return s;
      });
    };
    const exe = await this.executableFor(tool);
    const show = (bin: string, argv: string[]) => [bin, ...argv.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a))].join(' ');
    switch (tool.id) {
      case 'builtin:git_status':
        return { exe: exe ?? 'git', argv: ['status', '--short', '--branch'], display: 'git status --short --branch', network: false };
      case 'builtin:git_diff': {
        const argv = ['diff', '--no-color'];
        if (args.staged === true) argv.push('--staged');
        if (args.stat === true) argv.push('--stat');
        if (typeof args.path === 'string' && args.path.trim()) {
          const rel = args.path.trim();
          if (rel.startsWith('-') || rel.includes('\0') || rel.includes('..')) throw new ToolError('“path” must be a path inside your workspace.');
          argv.push('--', rel);
        }
        return { exe: exe ?? 'git', argv, display: show('git', argv), network: false };
      }
      case 'builtin:git_log': {
        const limit = Math.min(100, Math.max(1, Number(args.limit ?? 20) || 20));
        const argv = ['log', '--oneline', '--decorate', '-n', String(limit)];
        return { exe: exe ?? 'git', argv, display: show('git', argv), network: false };
      }
      case 'builtin:run_tests':
        if (!this.deps.testCommand(project)) throw new ToolError('No test command is configured or detected for this project.');
        return { special: 'tests' };
      case 'project:npm_script': {
        const script = typeof args.script === 'string' ? args.script.trim() : '';
        if (!/^[\w:.-]{1,80}$/.test(script)) throw new ToolError('“script” must name a script from package.json.');
        const pkgPath = join(cwd, 'package.json');
        const scripts = existsSync(pkgPath) ? ((JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {}) : {};
        if (!(script in scripts)) throw new ToolError(`package.json has no script “${script}”. Available: ${Object.keys(scripts).join(', ') || 'none'}.`);
        const extra = strings(args.args, 'args');
        const argv = ['run', script, ...(extra.length ? ['--', ...extra] : [])];
        return { exe: exe ?? 'npm', argv, display: show('npm', argv), network: false };
      }
      default:
        break;
    }
    if (!exe) throw new ToolError(`${tool.name} is not installed or its executable was not found.`);
    const argv = strings(args.argv, 'argv');
    if (tool.kind === 'custom') {
      const full = [...(tool.command ?? []).slice(1), ...argv];
      return { exe, argv: full, display: show(tool.command?.[0] ?? exe, full), network: tool.network };
    }
    const json = tool.kind === 'cli_anything' && args.json !== false ? ['--json'] : [];
    const full = [...json, ...argv];
    return { exe, argv: full, display: show(tool.install?.entryPoint ?? exe, full), network: tool.network };
  }
}
