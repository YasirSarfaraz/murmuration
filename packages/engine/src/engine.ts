import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  newId,
  newSecretToken,
  nowIso,
  RpcError,
  RPC_ERRORS,
  rpcParamSchemas,
  redactSecrets,
  truncateMiddle,
  wrapUntrusted,
  type AppInfo,
  type ArtifactRef,
  type DiagnosticsInfo,
  type MemoryEntry,
  type RpcMethod,
  type RpcResults,
  type TimelineItem,
  type WorkflowDefinition,
} from '@alien/shared';
import { CollaborationService } from './comms/collaboration.js';
import { EventBus } from './events/bus.js';
import { Git } from './git/git.js';
import { WorktreeService } from './git/worktrees.js';
import type { ToolRegistryBridge } from './mcp/server.js';
import { McpTokenHub } from './mcp/tokens.js';
import { LogSink, type LogLevel, type Logger } from './observability/logger.js';
import { PermissionManager } from './permissions/manager.js';
import { Db } from './persistence/db.js';
import { Store } from './persistence/store.js';
import { randomBytes } from 'node:crypto';
import { KeyringCredentialStore, MemoryCredentialStore, ScopedCredentialStore, type CredentialStore } from './platform/credentials.js';
import { buildChildEnv, IS_WINDOWS, resolveExecutable, runCommand } from './platform/process.js';
import { ProjectService } from './projects/service.js';
import { ProviderRegistry } from './providers/registry.js';
import type { DriverKind } from '@alien/shared';
import type { ProviderDriver } from './providers/types.js';
import { EngineServer } from './server/http.js';
import { AgentRuntime } from './sessions/runtime.js';
import { Scheduler } from './sessions/scheduler.js';
import { SessionService } from './sessions/service.js';
import { WorkspaceResolver } from './sessions/workspaces.js';
import { SettingsService } from './settings.js';
import { TerminalManager } from './terminal/manager.js';
import { exportSession } from './context/export.js';
import { installSkillPacks } from './context/skill-packs.js';
import { agentSummaryId, MemoryService } from './context/memory.js';
import { installStdioBridge, stdioBridgeSpec } from './mcp/stdio-bridge.js';
import { setAcpStdioBridgeFactory } from './providers/drivers/acp.js';
import { ToolError, ToolRegistry } from './tools/registry.js';
import { BUILTIN_WORKFLOWS } from './workflows/builtin.js';
import { validateWorkflow, WorkflowRunner, type VerificationResult } from './workflows/runner.js';

export const ENGINE_VERSION = '0.1.0';
export const MCP_SERVER_NAME = 'murmur';

export interface EngineOptions {
  dataDir: string;
  host?: string;
  port?: number;
  uiToken?: string;
  logLevel?: LogLevel;
  consoleLog?: boolean;
  credentials?: CredentialStore;
  /**
   * The app's main profile: it may adopt secrets stored before keys were scoped per profile. Leave unset for test and
   * secondary profiles so they never touch another profile's entries.
   */
  adoptLegacySecrets?: boolean;
  version?: string;
  electronVersion?: string;
  refreshProvidersOnStart?: boolean;
  worktreeRoot?: string;
  extraDrivers?: Partial<Record<DriverKind, ProviderDriver>>;
  /** Extra allowed WebSocket origins (dev server). */
  allowedOrigins?: string[];
}

type Handler = (params: never) => Promise<unknown> | unknown;

export class Engine {
  readonly startedAt = nowIso();
  readonly bus = new EventBus();
  readonly logs: LogSink;
  readonly log: Logger;
  readonly db: Db;
  readonly store: Store;
  readonly settings: SettingsService;
  readonly credentials: ScopedCredentialStore;
  readonly providers: ProviderRegistry;
  readonly permissions: PermissionManager;
  readonly scheduler: Scheduler;
  readonly tokens = new McpTokenHub();
  readonly git = new Git();
  readonly worktrees: WorktreeService;
  readonly runtime: AgentRuntime;
  readonly collab: CollaborationService;
  readonly workflows: WorkflowRunner;
  readonly tools: ToolRegistry;
  readonly memory: MemoryService;
  private skillPacks?: { superpowers: string };
  readonly sessions: SessionService;
  readonly projects: ProjectService;
  readonly terminals: TerminalManager;
  readonly server: EngineServer;
  readonly uiToken: string;
  /** Tool registry exposed to agents through `list_tools`/`run_tool` (set by the tools subsystem). */
  toolBridge?: ToolRegistryBridge;
  private readonly handlers: Record<string, Handler>;
  private stopped = false;

  private constructor(readonly options: EngineOptions) {
    mkdirSync(options.dataDir, { recursive: true });
    this.logs = new LogSink({ dir: join(options.dataDir, 'logs'), level: options.logLevel ?? 'info', console: options.consoleLog });
    this.log = this.logs.logger('engine');
    this.db = new Db(join(options.dataDir, 'alien.db'));
    this.store = new Store(this.db);
    this.settings = new SettingsService(this.store);
    this.credentials = new ScopedCredentialStore(options.credentials ?? Engine.defaultCredentials(this.log), this.secretScope(), options.adoptLegacySecrets === true);
    this.providers = new ProviderRegistry(this.store, this.bus, this.logs.logger('providers'), this.credentials, options.extraDrivers, join(options.dataDir, 'accounts'));
    this.permissions = new PermissionManager(this.store, this.bus, this.logs.logger('permissions'), {
      onApprovalChanged: (a) => this.sessions?.recomputeStatus(a.sessionId),
    });
    this.scheduler = new Scheduler({
      global: () => this.settings.get().maxConcurrentRuns,
      perProvider: () => this.settings.get().maxConcurrentRunsPerProvider,
      perSession: (id) => this.store.getSession(id)?.settings.maxConcurrentRuns ?? 4,
    });
    const worktreeRoot =
      options.worktreeRoot ?? this.settings.get().worktreeRoot ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Murmuration', 'wt');
    this.worktrees = new WorktreeService(this.store, this.bus, this.git, worktreeRoot, this.logs.logger('git'));
    this.uiToken = options.uiToken ?? newSecretToken();
    this.server = new EngineServer(this, {
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 0,
      uiToken: this.uiToken,
      allowedOrigins: options.allowedOrigins ?? [],
    });
    this.runtime = new AgentRuntime({
      store: this.store,
      bus: this.bus,
      providers: this.providers,
      permissions: this.permissions,
      scheduler: this.scheduler,
      tokens: this.tokens,
      log: this.logs.logger('runtime'),
      runDir: join(options.dataDir, 'run'),
      transcriptsDir: join(options.dataDir, 'transcripts'),
      mcpUrl: () => this.server.mcpUrl,
      mcpServerName: MCP_SERVER_NAME,
      toolTimeoutSec: () => 3600,
      onRunChanged: (sid) => this.sessions?.recomputeStatus(sid),
      skillPackDir: (name) => (name === 'superpowers' ? this.skillPacks?.superpowers : undefined),
    });
    this.collab = new CollaborationService({
      store: this.store,
      bus: this.bus,
      runtime: this.runtime,
      providers: this.providers,
      workspaces: new WorkspaceResolver(this.worktrees),
      log: this.logs.logger('collab'),
      mcpServerName: MCP_SERVER_NAME,
      onSessionChanged: (sid) => this.sessions?.recomputeStatus(sid),
      worktrees: this.worktrees,
      permissions: this.permissions,
    });
    this.workflows = new WorkflowRunner({
      store: this.store,
      bus: this.bus,
      collab: this.collab,
      providers: this.providers,
      log: this.logs.logger('workflows'),
      verify: (sessionId, cwd, command) => this.verifyCommand(sessionId, cwd, command),
      testCommand: (project) => project.settings.testCommand ?? detectTestCommand(project.path),
      onActivityChanged: (sid) => this.sessions?.recomputeStatus(sid),
    });
    this.sessions = new SessionService({
      store: this.store,
      bus: this.bus,
      providers: this.providers,
      collab: this.collab,
      runtime: this.runtime,
      permissions: this.permissions,
      git: this.git,
      settings: this.settings,
      log: this.logs.logger('sessions'),
      workflows: this.workflows,
    });
    this.projects = new ProjectService(this.store, this.bus, this.git);
    this.terminals = new TerminalManager(this.bus, this.logs.logger('terminal'));
    this.tools = new ToolRegistry({
      store: this.store,
      bus: this.bus,
      log: this.logs.logger('tools'),
      permissions: this.permissions,
      toolsDir: join(options.dataDir, 'tools'),
      testCommand: (project) => project.settings.testCommand ?? detectTestCommand(project.path),
      verify: (sessionId, cwd, command) => this.verifyCommand(sessionId, cwd, command),
      credentials: this.credentials,
    });
    this.toolBridge = this.tools;
    this.memory = new MemoryService(this.store, this.bus, this.logs.logger('memory'));
    this.handlers = this.buildHandlers();
    this.logs.onRecord((r) => {
      if (r.level === 'error' || r.level === 'warn') this.bus.emit({ type: 'log', level: r.level, message: r.msg, time: r.time, component: r.component });
    });
  }

  /** This profile's stable secret scope: a random id kept in its own database, created on first start. */
  private secretScope(): string {
    const existing = this.store.getSetting<string>('profile.secretScope', '');
    if (existing) return existing;
    const scope = `profile-${randomBytes(6).toString('hex')}`;
    this.store.setSetting('profile.secretScope', scope);
    return scope;
  }

  private static defaultCredentials(log: Logger): CredentialStore {
    try {
      return new KeyringCredentialStore();
    } catch (err) {
      log.warn('Windows Credential Manager unavailable; using in-memory secret store', { err });
      return new MemoryCredentialStore();
    }
  }

  static async start(options: EngineOptions): Promise<Engine> {
    const engine = new Engine(options);
    // ACP agents that cannot reach HTTP MCP servers launch this bridge (stdio ⇄ the engine's /mcp endpoint).
    const bridge = installStdioBridge(join(options.dataDir, 'run'));
    try {
      engine.skillPacks = installSkillPacks(options.dataDir);
    } catch (err) {
      engine.log.warn('skill packs could not be installed', { err });
    }
    setAcpStdioBridgeFactory((mcp) => stdioBridgeSpec(bridge, mcp));
    engine.seedBuiltinWorkflows();
    engine.tools.seed();
    await engine.server.start();
    const recovered = engine.sessions.recoverAfterRestart();
    engine.permissions.expireStale();
    engine.log.info('engine started', { port: engine.server.port, dataDir: options.dataDir, recovered });
    if (options.refreshProvidersOnStart !== false) {
      void engine.providers.refresh().catch((err: Error) => engine.log.warn('initial provider refresh failed', { err }));
    }
    return engine;
  }

  get port(): number {
    return this.server.port;
  }

  appInfo(): AppInfo {
    return {
      version: this.options.version ?? ENGINE_VERSION,
      dataDir: this.options.dataDir,
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
      electron: this.options.electronVersion ?? process.versions.electron,
      engineStartedAt: this.startedAt,
      mcpUrl: this.server.mcpUrl ?? '',
    };
  }

  /** Validate params and dispatch a UI JSON-RPC call. */
  async rpc(method: string, params: unknown): Promise<unknown> {
    const schema = (rpcParamSchemas as Record<string, { safeParse: (v: unknown) => { success: boolean; data?: unknown; error?: { issues: { path: PropertyKey[]; message: string }[] } } }>)[method];
    const handler = this.handlers[method];
    if (!schema || !handler) throw new RpcError(RPC_ERRORS.methodNotFound, `Unknown method ${method}`);
    const parsed = schema.safeParse(params ?? {});
    if (!parsed.success) {
      const issue = parsed.error?.issues[0];
      throw new RpcError(RPC_ERRORS.invalidParams, `Invalid params for ${method}: ${issue ? `${issue.path.map(String).join('.')} ${issue.message}` : 'invalid'}`);
    }
    return (handler as (p: unknown) => unknown)(parsed.data);
  }

  private loginTerminal(providerId: string, kind: 'login' | 'logout'): Promise<RpcResults['providers.login']> {
    const manifest = this.providers.manifest(providerId);
    if (!manifest) throw new RpcError(RPC_ERRORS.notFound, 'Unknown provider');
    const spec = kind === 'login' ? manifest.login : manifest.logout;
    if (!spec) throw new RpcError(RPC_ERRORS.invalidRequest, `${manifest.displayName} has no ${kind} flow`);
    return this.providers.binary(providerId).then(async (binary) => {
      if (!binary) throw new RpcError(RPC_ERRORS.invalidRequest, `${manifest.displayName} is not installed`);
      this.store.audit('user', `provider.${kind}`, providerId);
      const term = await this.terminals.create({
        command: binary,
        args: spec.args,
        title: `${manifest.displayName} · ${kind === 'login' ? 'sign in' : 'sign out'}`,
        purpose: kind,
        providerId,
        cwd: homedir(),
        // The provider's effective environment: an additional account signs in to its own home folder.
        env: this.providers.config(providerId).env,
        onExit: () => {
          void this.providers.refresh(providerId, { models: true }).catch((err: Error) => this.log.warn('refresh after sign-in failed', { providerId, err }));
        },
      });
      return {
        terminalId: term.id,
        message: spec.notes ?? `Running ${manifest.displayName} ${kind} in a terminal. Follow the instructions there.`,
      };
    });
  }

  /**
   * A session summary written by one of its agents, on the user's request (one read-only agent turn on their
   * subscription). Stored as session memory and used in hand-offs ahead of the automatic digest.
   */
  private async summarizeSession(sessionId: string, participantId?: string): Promise<MemoryEntry> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new RpcError(RPC_ERRORS.invalidRequest, 'Session not found');
    const author = this.store.getParticipant(sessionId, participantId ?? session.primaryParticipantId);
    if (!author) throw new RpcError(RPC_ERRORS.invalidRequest, 'That agent is not in this session.');
    const digest = this.memory.refresh(sessionId)?.content ?? '(no finished work yet)';
    const recent = this.store
      .listMessages(sessionId)
      .slice(-40)
      .map((m) => `- ${m.from} → ${m.to} (${m.type}): ${truncateMiddle((m.summary ?? m.content).replace(/\s+/g, ' '), 400)}`)
      .join('\n');
    const instructions = [
      'Write a concise summary of this session for the other agents who will continue the work. Do not modify files and do not use tools.',
      'Use these headings: Goal, Decisions, Done, Open items. At most 300 words. Be specific (files, branches, test results).',
      `Automatic digest of the session:\n${wrapUntrusted('session-digest', digest)}`,
      `Recent messages:\n${wrapUntrusted('recent-messages', recent || '(none)')}`,
      'Wrap the summary itself in <SUMMARY></SUMMARY>.',
    ].join('\n\n');
    const task = await this.collab.runStep(sessionId, { assignee: author.id, title: 'Summarize the session', instructions, writeAccess: false, isolation: 'shared' });
    if (task.status !== 'completed') throw new RpcError(RPC_ERRORS.invalidRequest, `${author.displayName} could not write the summary: ${task.error ?? task.status}`);
    const text = (task.resultSummary ?? task.resultFull ?? '').trim();
    const now = nowIso();
    return this.store.upsertMemory({
      id: agentSummaryId(sessionId),
      projectId: session.projectId,
      scope: 'session',
      scopeId: sessionId,
      kind: 'summary',
      title: `Session summary by ${author.displayName}`,
      content: redactSecrets(truncateMiddle(text, 4000)),
      tags: ['summary', 'agent'],
      source: author.id,
      createdAt: this.store.getMemory(agentSummaryId(sessionId))?.createdAt ?? now,
      updatedAt: now,
    });
  }

  private async toolCall<T>(fn: () => T | Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ToolError) throw new RpcError(RPC_ERRORS.invalidRequest, err.message);
      throw err;
    }
  }

  /**
   * Installs a curated or catalog tool after the user clicked Install (and confirmed the exact command) in the UI:
   * `uv tool install <pinned spec>` into the app's own tool directory, visible in a terminal, then re-validated.
   */
  private async installTool(toolId: string): Promise<RpcResults['tools.install']> {
    const { tool, command, args } = this.tools.installCommand(toolId);
    const uv = await resolveExecutable(['uv']);
    if (!uv) throw new ToolError('uv is required for isolated tool installs. Install it from https://docs.astral.sh/uv/ and try again.');
    mkdirSync(this.tools.binDir, { recursive: true });
    this.store.audit('user', 'tool.install', toolId, { command: [command, ...args] });
    const term = await this.terminals.create({
      command: uv,
      args,
      title: `Install ${tool.name}`,
      purpose: 'install',
      env: this.tools.uvEnv(),
      onExit: (code) => {
        void this.tools
          .validate(toolId)
          .then((t) => this.bus.emit({ type: 'notice', level: t.validation?.ok ? 'success' : 'warning', message: t.validation?.ok ? `${tool.name} installed and validated. Enable it to let agents use it.` : `${tool.name}: install finished (exit ${code}) but validation failed: ${t.validation?.message ?? ''}` }))
          .catch((err: Error) => this.log.warn('tool validation after install failed', { toolId, err }));
      },
    });
    return { terminalId: term.id, message: `Installing ${tool.name} (pinned: ${tool.source?.pinnedRevision ?? tool.install?.spec}) into the app's tool folder.` };
  }

  // ───────────── image attachments (stored per session in the app's data folder) ─────────────

  private attachmentsDir(sessionId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId) || !this.store.getSession(sessionId)) throw new RpcError(RPC_ERRORS.notFound, 'Session not found');
    return join(this.options.dataDir, 'attachments', sessionId);
  }

  private addAttachment(sessionId: string, name: string, mimeType: string, data: string): ArtifactRef {
    const dir = this.attachmentsDir(sessionId);
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new RpcError(RPC_ERRORS.invalidRequest, 'Images must be between 1 byte and 8 MB.');
    // The content must really be the declared image type (magic bytes), not just carry its name.
    const magic: Record<string, (b: Buffer) => boolean> = {
      'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8,
      'image/gif': (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
      'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
    };
    if (!magic[mimeType]?.(bytes)) throw new RpcError(RPC_ERRORS.invalidRequest, `The file is not a valid ${mimeType.replace('image/', '').toUpperCase()} image.`);
    const id = newId('att');
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[mimeType]!;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.${ext}`);
    writeFileSync(file, bytes);
    return { id, kind: 'image', title: name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120), uri: file, mimeType, bytes: bytes.length };
  }

  private attachment(sessionId: string, id: string): ArtifactRef {
    const dir = this.attachmentsDir(sessionId);
    for (const [ext, mimeType] of [['png', 'image/png'], ['jpg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp']] as const) {
      const file = join(dir, `${id}.${ext}`);
      if (existsSync(file)) return { id, kind: 'image', title: `${id}.${ext}`, uri: file, mimeType, bytes: statSync(file).size };
    }
    throw new RpcError(RPC_ERRORS.notFound, 'Attachment not found');
  }

  /** Built-in workflow templates are (re)written on every start so they track the shipped version. */
  private seedBuiltinWorkflows(): void {
    for (const wf of BUILTIN_WORKFLOWS) {
      const existing = this.store.getWorkflow(wf.id);
      this.store.upsertWorkflow({ ...wf, builtin: true, createdAt: existing?.createdAt ?? wf.createdAt });
    }
  }

  private saveWorkflow(workflow: WorkflowDefinition): WorkflowDefinition {
    if (BUILTIN_WORKFLOWS.some((b) => b.id === workflow.id)) {
      throw new RpcError(RPC_ERRORS.invalidRequest, 'Built-in workflows cannot be changed. Duplicate it and edit the copy.');
    }
    if (!workflow.name?.trim()) throw new RpcError(RPC_ERRORS.invalidRequest, 'A workflow needs a name.');
    if (!Array.isArray(workflow.steps) || workflow.steps.length === 0) throw new RpcError(RPC_ERRORS.invalidRequest, 'A workflow needs at least one step.');
    try {
      validateWorkflow(workflow);
    } catch (err) {
      throw new RpcError(RPC_ERRORS.invalidRequest, (err as Error).message);
    }
    const existing = workflow.id ? this.store.getWorkflow(workflow.id) : undefined;
    return this.store.upsertWorkflow({
      ...workflow,
      id: workflow.id || newId('wf'),
      builtin: false,
      createdAt: existing?.createdAt ?? nowIso(),
      updatedAt: nowIso(),
    });
  }

  private async runTests(sessionId: string, command?: string, cwd?: string): Promise<RpcResults['tests.run']> {
    const session = this.sessions.get(sessionId);
    const project = this.projects.get(session.projectId);
    const dir = cwd && existsSync(cwd) ? cwd : project.path;
    const cmd = command ?? project.settings.testCommand ?? detectTestCommand(dir);
    if (!cmd) throw new RpcError(RPC_ERRORS.invalidRequest, 'No test command configured or detected. Set one in the project settings.');
    const r = await this.verifyCommand(sessionId, dir, cmd);
    return { passed: r.passed, exitCode: r.exitCode, output: r.output, durationMs: r.durationMs };
  }

  /** Runs a verification command (tests, build, lint) and records the outcome in the timeline and session memory. */
  private async verifyCommand(sessionId: string, dir: string, cmd: string): Promise<VerificationResult> {
    const session = this.sessions.get(sessionId);
    const project = this.projects.get(session.projectId);
    const env = await buildChildEnv({ CI: '1', FORCE_COLOR: '0' });
    const res = IS_WINDOWS
      ? await runCommand('cmd.exe', ['/d', '/s', '/c', cmd], { cwd: dir, env, timeoutMs: 15 * 60_000 })
      : await runCommand('/bin/sh', ['-c', cmd], { cwd: dir, env, timeoutMs: 15 * 60_000 });
    const passed = res.code === 0 && !res.timedOut;
    const output = truncateMiddle(`${res.stdout}\n${res.stderr}`.trim(), 20_000);
    const item: TimelineItem = this.store.appendTimeline({
      sessionId,
      kind: 'test',
      actor: 'system',
      data: { kind: 'test', command: cmd, passed, exitCode: res.code, output, durationMs: res.durationMs },
    });
    this.bus.emit({ type: 'timeline.upsert', item });
    this.store.insertMemory({
      id: newId('mem'),
      projectId: project.id,
      scope: 'session',
      scopeId: sessionId,
      kind: 'test_result',
      title: `${passed ? 'PASS' : 'FAIL'}: ${cmd}`,
      content: truncateMiddle(output, 4000),
      tags: ['tests'],
      source: 'system',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
    return { command: cmd, passed, exitCode: res.code, output, durationMs: res.durationMs };
  }

  private diagnostics(): DiagnosticsInfo {
    let dbSize = 0;
    try {
      dbSize = statSync(this.db.file).size;
    } catch {
      dbSize = 0;
    }
    return {
      engine: {
        version: this.options.version ?? ENGINE_VERSION,
        uptimeSec: Math.round((Date.now() - Date.parse(this.startedAt)) / 1000),
        pid: process.pid,
        dataDir: this.options.dataDir,
        dbSizeBytes: dbSize,
        mcpUrl: this.server.mcpUrl ?? '',
      },
      providers: this.providers.list().map((p) => ({ id: p.id, install: p.install.state, auth: p.auth.state, detail: p.install.error ?? p.auth.detail })),
      activeRuns: this.runtime.activeRunList().length,
      pendingApprovals: this.permissions.pendingCount(),
      credentialStore: this.credentials.backend instanceof KeyringCredentialStore ? 'windows-credential-manager' : 'memory',
      recentErrors: this.logs
        .recentErrors()
        .slice(-25)
        .reverse()
        .map((r) => ({ time: r.time, message: r.msg, component: r.component })),
      terminals: this.terminals.count(),
    };
  }

  private buildHandlers(): Record<string, Handler> {
    type P<M extends RpcMethod> = import('@alien/shared').RpcParams<M>;
    const h = {
      'app.info': () => this.appInfo(),
      'app.shutdown': async () => {
        setTimeout(() => void this.stop(), 50);
        return { ok: true };
      },
      'settings.get': () => this.settings.get(),
      'settings.update': (p: P<'settings.update'>) => {
        const s = this.settings.update(p.patch);
        this.logs.setLevel(s.logLevel);
        return s;
      },

      'providers.list': () => this.providers.list(),
      'providers.refresh': (p: P<'providers.refresh'>) => this.providers.refresh(p.providerId, { models: true }),
      'providers.configure': (p: P<'providers.configure'>) => this.providers.configure(p.providerId, p.patch as never),
      'providers.login': (p: P<'providers.login'>) => this.loginTerminal(p.providerId, 'login'),
      'providers.logout': async (p: P<'providers.logout'>) => {
        const r = await this.loginTerminal(p.providerId, 'logout');
        return { terminalId: r.terminalId, message: r.message };
      },
      'providers.install': async (p: P<'providers.install'>) => {
        const m = this.providers.manifest(p.providerId);
        if (!m?.install?.command) throw new RpcError(RPC_ERRORS.invalidRequest, 'No install command is known for this provider; see its documentation.');
        const [command, ...args] = m.install.command;
        this.store.audit('user', 'provider.install', p.providerId, { command: m.install.command });
        const term = await this.terminals.create({
          command: command!,
          args,
          title: `Install ${m.displayName}`,
          purpose: 'install',
          providerId: m.id,
          cwd: homedir(),
          onExit: () => void this.providers.refresh(m.id, { models: true }),
        });
        return { terminalId: term.id, message: `Installing ${m.displayName} in a terminal.` };
      },
      'providers.test': (p: P<'providers.test'>) => this.providers.test(p.providerId),
      'providers.addCustom': (p: P<'providers.addCustom'>) => this.providers.addCustom(p),
      'providers.removeCustom': (p: P<'providers.removeCustom'>) => {
        this.providers.removeCustom(p.providerId);
        return { ok: true };
      },
      'providers.addAccount': (p: P<'providers.addAccount'>) => {
        try {
          return this.providers.addAccount(p.providerId, p.label);
        } catch (err) {
          throw new RpcError(RPC_ERRORS.invalidRequest, (err as Error).message);
        }
      },
      'providers.removeAccount': async (p: P<'providers.removeAccount'>) => {
        // Stop the account's running agent processes first so its folder is not in use.
        for (const s of this.store.listSessions()) {
          for (const part of this.store.listParticipants(s.id).filter((x) => x.providerId === p.providerId)) {
            await this.runtime.disposeParticipant(s.id, part.id).catch(() => undefined);
          }
        }
        try {
          return { ok: true as const, ...(await this.providers.removeAccount(p.providerId, p.deleteHome)) };
        } catch (err) {
          throw new RpcError(RPC_ERRORS.invalidRequest, (err as Error).message);
        }
      },
      'providers.setApiKey': (p: P<'providers.setApiKey'>) => {
        this.providers.setApiKey(p.providerId, p.apiKey);
        return this.providers.info(p.providerId);
      },

      'projects.list': () => this.projects.list(),
      'projects.add': (p: P<'projects.add'>) => this.projects.add(p.path, p.name),
      'projects.create': (p: P<'projects.create'>) => this.projects.create(p.parentDir, p.name, p.initGit),
      'projects.remove': (p: P<'projects.remove'>) => {
        this.projects.remove(p.projectId);
        return { ok: true };
      },
      'projects.update': (p: P<'projects.update'>) => this.projects.update(p.projectId, p.patch),
      'projects.files': (p: P<'projects.files'>) => this.projects.files(p.projectId, p.dir),

      'sessions.list': (p: P<'sessions.list'>) => this.sessions.list(p.projectId),
      'sessions.get': (p: P<'sessions.get'>) => this.sessions.detail(p.sessionId),
      'sessions.create': (p: P<'sessions.create'>) => this.sessions.create(p as never),
      'sessions.update': (p: P<'sessions.update'>) => this.sessions.update(p as never),
      'sessions.delete': async (p: P<'sessions.delete'>) => {
        await this.sessions.delete(p.sessionId);
        return { ok: true };
      },
      'sessions.timeline': (p: P<'sessions.timeline'>) => this.store.listTimeline(p.sessionId, p.afterSeq ?? 0, p.limit ?? 2000),
      'sessions.messages': (p: P<'sessions.messages'>) => this.store.listMessages(p.sessionId, { limit: 5000 }),
      'sessions.send': (p: P<'sessions.send'>) => this.sessions.send(p.sessionId, p.content, p.target, p.files, (p.images ?? []).map((a) => this.attachment(p.sessionId, a))),
      'attachments.add': (p: P<'attachments.add'>) => this.addAttachment(p.sessionId, p.name, p.mimeType, p.data),
      'attachments.read': (p: P<'attachments.read'>) => {
        const a = this.attachment(p.sessionId, p.artifactId);
        const bytes = readFileSync(a.uri!);
        return { dataUrl: `data:${a.mimeType};base64,${bytes.toString('base64')}`, mimeType: a.mimeType!, bytes: bytes.length };
      },
      'sessions.stop': async (p: P<'sessions.stop'>) => {
        await this.sessions.stop(p.sessionId);
        return { ok: true };
      },
      'sessions.pause': (p: P<'sessions.pause'>) => {
        this.sessions.pause(p.sessionId);
        return { ok: true };
      },
      'sessions.resume': async (p: P<'sessions.resume'>) => {
        await this.sessions.resume(p.sessionId);
        return { ok: true };
      },
      'sessions.addParticipant': (p: P<'sessions.addParticipant'>) => this.sessions.addParticipant(p.sessionId, p.participant as never),
      'sessions.updateParticipant': (p: P<'sessions.updateParticipant'>) =>
        this.sessions.updateParticipant(p.sessionId, p.participantId, { role: p.role, model: p.model, permissions: p.permissions }),
      'sessions.removeParticipant': (p: P<'sessions.removeParticipant'>) => this.sessions.removeParticipant(p.sessionId, p.participantId),
      'sessions.runs': (p: P<'sessions.runs'>) => this.store.listRuns(p.sessionId),
      'sessions.runWorkflow': (p: P<'sessions.runWorkflow'>) => {
        if (p.workflowId && !this.store.getWorkflow(p.workflowId)) throw new RpcError(RPC_ERRORS.notFound, 'Workflow not found');
        try {
          return this.sessions.runWorkflow(p.sessionId, p.content, p.workflowId);
        } catch (err) {
          throw new RpcError(RPC_ERRORS.invalidRequest, (err as Error).message);
        }
      },

      'tasks.list': (p: P<'tasks.list'>) => this.store.listTasks(p.sessionId),
      'tasks.cancel': (p: P<'tasks.cancel'>) => this.collab.cancelTask(p.taskId, p.reason ?? 'Cancelled by the user', 'user'),

      'approvals.list': (p: P<'approvals.list'>) => this.store.listApprovals(p.sessionId),
      'approvals.respond': (p: P<'approvals.respond'>) => this.permissions.respond(p.approvalId, p.decision, p.reason),

      'terminals.list': () => this.terminals.list(),
      'terminals.create': async (p: P<'terminals.create'>) => {
        const settings = this.settings.get();
        const profile = settings.terminalProfiles.find((t) => t.id === (p.profileId ?? settings.defaultTerminalProfile)) ?? settings.terminalProfiles[0]!;
        return this.terminals.create({ command: profile.command, args: profile.args, cwd: p.cwd, title: profile.name, purpose: 'shell', cols: p.cols, rows: p.rows });
      },
      'terminals.write': (p: P<'terminals.write'>) => {
        this.terminals.write(p.terminalId, p.data);
        return { ok: true };
      },
      'terminals.resize': (p: P<'terminals.resize'>) => {
        this.terminals.resize(p.terminalId, p.cols, p.rows);
        return { ok: true };
      },
      'terminals.kill': async (p: P<'terminals.kill'>) => {
        await this.terminals.kill(p.terminalId);
        return { ok: true };
      },
      'terminals.buffer': (p: P<'terminals.buffer'>) => ({ data: this.terminals.buffer(p.terminalId) }),

      'git.status': (p: P<'git.status'>) => this.git.status(p.cwd ?? this.projects.get(p.projectId).path),
      'git.diff': (p: P<'git.diff'>) => this.git.diffDetailed(p.cwd ?? this.projects.get(p.projectId).path, { staged: p.staged, ref: p.ref, file: p.path, includeUntracked: !p.ref && !p.staged }),
      'git.log': (p: P<'git.log'>) => this.git.log(this.projects.get(p.projectId).path, p.limit ?? 50, p.ref),
      'git.branches': (p: P<'git.branches'>) => this.git.branches(this.projects.get(p.projectId).path),
      'git.checkoutBranch': async (p: P<'git.checkoutBranch'>) => {
        const path = this.projects.get(p.projectId).path;
        await this.git.checkout(path, p.branch, p.create);
        this.store.audit('user', 'git.checkout', p.branch, { create: p.create });
        return this.git.status(path);
      },
      'git.worktrees': (p: P<'git.worktrees'>) => this.store.listWorktrees(p.projectId),
      'git.removeWorktree': async (p: P<'git.removeWorktree'>) => {
        await this.worktrees.remove(p.worktreeId);
        return { ok: true };
      },
      'git.mergeWorktree': (p: P<'git.mergeWorktree'>) => {
        this.store.audit('user', 'git.merge.request', p.worktreeId);
        return this.worktrees.merge(p.worktreeId);
      },
      'git.checkpoint': (p: P<'git.checkpoint'>) => this.worktrees.checkpoint(this.projects.get(p.projectId), p.sessionId, p.description),
      'git.checkpoints': (p: P<'git.checkpoints'>) => this.store.listCheckpoints(p.projectId),
      'git.rollback': async (p: P<'git.rollback'>) => ({ ok: true as const, message: await this.worktrees.rollback(p.checkpointId) }),
      'git.commit': async (p: P<'git.commit'>) => {
        const sha = await this.git.commitAll(p.cwd ?? this.projects.get(p.projectId).path, p.message);
        if (!sha) throw new RpcError(RPC_ERRORS.invalidRequest, 'Nothing to commit');
        this.store.audit('user', 'git.commit', sha);
        return { sha };
      },

      'tests.run': (p: P<'tests.run'>) => this.runTests(p.sessionId, p.command, p.cwd),

      'memory.list': (p: P<'memory.list'>) => {
        const inScope = (m: MemoryEntry) => !p.sessionId || m.scope === 'project' || m.scopeId === p.sessionId;
        const base = p.query?.trim() ? this.store.searchMemories(p.projectId, p.query, 200).filter(inScope) : this.store.listMemories(p.projectId, p.sessionId);
        return base.filter((m) => !p.kind || m.kind === p.kind).slice(0, p.limit ?? 200);
      },
      'memory.get': (p: P<'memory.get'>) => {
        const memory = this.store.getMemory(p.memoryId);
        if (!memory) throw new RpcError(RPC_ERRORS.notFound, 'Memory not found');
        const usedBy = this.store.tasksUsingMemory(memory.id).map((t) => ({ taskId: t.id, title: t.title, assignee: t.assignee, sessionId: t.sessionId, createdAt: t.createdAt }));
        return { memory, usedBy };
      },
      'memory.pin': (p: P<'memory.pin'>) => {
        const m = this.store.setMemoryPinned(p.memoryId, p.pinned);
        if (!m) throw new RpcError(RPC_ERRORS.notFound, 'Memory not found');
        this.store.audit('user', p.pinned ? 'memory.pin' : 'memory.unpin', p.memoryId);
        return m;
      },
      'memory.digest': (p: P<'memory.digest'>) => ({ memory: this.memory.refresh(p.sessionId) ?? this.memory.digest(p.sessionId) ?? null }),
      'memory.summarize': async (p: P<'memory.summarize'>) => ({ memory: await this.summarizeSession(p.sessionId, p.participantId) }),
      'memory.search': (p: P<'memory.search'>) => this.store.searchMemories(p.projectId, p.query, 30),
      'memory.write': (p: P<'memory.write'>) => {
        const entry: MemoryEntry = {
          id: newId('mem'),
          projectId: p.projectId,
          scope: p.scope,
          scopeId: p.scopeId,
          kind: p.kind,
          title: p.title,
          content: p.content,
          tags: p.tags ?? [],
          source: 'user',
          createdAt: nowIso(),
          updatedAt: nowIso(),
        };
        return this.store.insertMemory(entry);
      },
      'memory.delete': (p: P<'memory.delete'>) => {
        this.store.deleteMemory(p.memoryId);
        return { ok: true };
      },

      'workflows.list': () => this.store.listWorkflows(),
      'workflows.save': (p: P<'workflows.save'>) => this.saveWorkflow(p.workflow),
      'workflows.runs': (p: P<'workflows.runs'>) => this.store.listWorkflowRuns(p.sessionId),
      'workflows.resumeRun': (p: P<'workflows.resumeRun'>) => {
        const run = this.store.getWorkflowRun(p.runId);
        if (!run) throw new RpcError(RPC_ERRORS.notFound, 'Workflow run not found');
        try {
          const session = this.store.getSession(run.sessionId);
          if (session?.status === 'interrupted') this.store.upsertSession({ ...session, status: 'idle', updatedAt: nowIso() });
          this.workflows.resume(p.runId);
        } catch (err) {
          throw new RpcError(RPC_ERRORS.invalidRequest, (err as Error).message);
        }
        this.sessions.recomputeStatus(run.sessionId, true);
        return { ok: true as const };
      },
      'workflows.discardRun': (p: P<'workflows.discardRun'>) => {
        try {
          this.workflows.discard(p.runId);
        } catch (err) {
          throw new RpcError(RPC_ERRORS.invalidRequest, (err as Error).message);
        }
        const run = this.store.getWorkflowRun(p.runId);
        if (run) {
          const session = this.store.getSession(run.sessionId);
          if (session?.status === 'interrupted') this.store.upsertSession({ ...session, status: 'idle', updatedAt: nowIso() });
          this.sessions.recomputeStatus(run.sessionId, true);
        }
        return { ok: true as const };
      },
      'workflows.delete': (p: P<'workflows.delete'>) => {
        if (this.store.getWorkflow(p.workflowId)?.builtin) throw new RpcError(RPC_ERRORS.invalidRequest, 'Built-in workflows cannot be deleted.');
        this.store.deleteWorkflow(p.workflowId);
        return { ok: true };
      },

      'tools.list': () => this.tools.list(),
      'tools.setEnabled': (p: P<'tools.setEnabled'>) => this.toolCall(() => this.tools.setEnabled(p.toolId, p.enabled)),
      'tools.validate': (p: P<'tools.validate'>) => this.toolCall(() => this.tools.validate(p.toolId)),
      'tools.install': (p: P<'tools.install'>) => this.toolCall(() => this.installTool(p.toolId)),
      'tools.uvStatus': async () => {
        const path = await resolveExecutable(['uv']);
        return { installed: Boolean(path), path, winget: Boolean(await resolveExecutable(['winget'])) };
      },
      'tools.installUv': () =>
        this.toolCall(async () => {
          const winget = await resolveExecutable(['winget']);
          if (!winget) throw new ToolError('winget is not available. Install uv from https://docs.astral.sh/uv/getting-started/installation/ instead.');
          this.store.audit('user', 'tool.uv.install', 'uv', { command: ['winget', 'install', '--id', 'astral-sh.uv', '-e'] });
          // A visible terminal: winget's own agreements and prompts are answered by the user, not by Murmuration.
          const term = await this.terminals.create({
            command: winget,
            args: ['install', '--id', 'astral-sh.uv', '-e'],
            title: 'Install uv',
            purpose: 'install',
            onExit: (code) => {
              void resolveExecutable(['uv']).then((found) =>
                this.bus.emit({ type: 'notice', level: found ? 'success' : 'warning', message: found ? 'uv is installed. Catalog tools can be installed now.' : `winget finished (exit ${code}); uv is not on PATH yet. Restart Murmuration if it was just installed.` }),
              );
            },
          });
          return { terminalId: term.id };
        }),
      'tools.resolvePin': (p: P<'tools.resolvePin'>) =>
        this.toolCall(() =>
          this.tools.resolvePin(p.toolId, {
            gitHead: async (repo) => {
              const res = await this.git.raw(homedir(), ['ls-remote', repo, 'HEAD'], { timeoutMs: 30_000 });
              return res.stdout.trim().split(/\s+/)[0] ?? '';
            },
            pypiLatest: async (name) => {
              const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, { signal: AbortSignal.timeout(20_000) });
              if (!res.ok) throw new ToolError(`PyPI has no package “${name}” (HTTP ${res.status}).`);
              return String(((await res.json()) as { info?: { version?: string } }).info?.version ?? '');
            },
          }),
        ),
      'tools.addCustom': (p: P<'tools.addCustom'>) => this.toolCall(() => this.tools.addCustom(p)),
      'tools.remove': (p: P<'tools.remove'>) =>
        this.toolCall(() => {
          this.tools.remove(p.toolId);
          return { ok: true as const };
        }),
      'tools.addMcpServer': (p: P<'tools.addMcpServer'>) => this.toolCall(() => this.tools.addMcpServer(p)),
      'tools.setMcpToolEnabled': (p: P<'tools.setMcpToolEnabled'>) => this.toolCall(() => this.tools.setMcpToolEnabled(p.toolId, p.tool, p.enabled)),
      'tools.mcpSignIn': (p: P<'tools.mcpSignIn'>) => this.toolCall(() => this.tools.signInMcp(p.toolId)),
      'tools.mcpSignOut': (p: P<'tools.mcpSignOut'>) => this.toolCall(() => this.tools.signOutMcp(p.toolId)),
      'tools.refreshCatalog': () => {
        this.tools.seed();
        return this.tools.list();
      },

      'diagnostics.get': () => this.diagnostics(),
      'audit.list': (p: P<'audit.list'>) => this.store.listAudit(p.limit ?? 200),
      'stats.usage': (p: P<'stats.usage'>) => this.store.usageSummary(p.days),
      'sessions.export': (p: P<'sessions.export'>) => {
        try {
          const out = exportSession(this.store, p.sessionId, p.format);
          this.store.audit('user', 'session.export', p.sessionId, { format: p.format });
          return out;
        } catch (err) {
          throw new RpcError(RPC_ERRORS.notFound, (err as Error).message);
        }
      },
      'stats.get': () => ({
        ...this.store.stats(),
        activeSessions: this.store.listSessions().filter((s) => s.status === 'running' || s.status === 'waiting_approval').length,
        approvalsPending: this.permissions.pendingCount(),
      }),
    };
    return h as unknown as Record<string, Handler>;
  }

  /** Replace or add RPC handlers (used by optional subsystems registered after construction). */
  registerHandlers(handlers: Record<string, Handler>): void {
    Object.assign(this.handlers, handlers);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.log.info('engine stopping');
    // Order matters: stop background timers and new work, unblock agents, stop agents, drain bookkeeping, then close.
    this.workflows.shutdown();
    this.providers.dispose();
    this.memory.dispose();
    this.sessions.dispose();
    this.collab.shutdown();
    this.permissions.cancelAll();
    try {
      await this.runtime.shutdown();
    } catch (err) {
      this.log.warn('runtime shutdown failed', { err });
    }
    await this.collab.drain(15_000);
    await this.terminals.shutdown();
    await this.tools.dispose().catch(() => undefined);
    await this.server.stop();
    this.db.close();
  }
}

/** Best-effort test command detection for a project directory. */
export function detectTestCommand(dir: string): string | undefined {
  const pkg = join(dir, 'package.json');
  if (existsSync(pkg)) {
    try {
      const json = JSON.parse(readFileSync(pkg, 'utf8')) as { scripts?: Record<string, string> };
      const test = json.scripts?.test;
      if (test && !test.includes('no test specified')) return 'npm test';
    } catch {
      /* ignore malformed package.json */
    }
  }
  if (existsSync(join(dir, 'pytest.ini')) || existsSync(join(dir, 'pyproject.toml')) || existsSync(join(dir, 'tests'))) return 'python -m pytest -q';
  if (existsSync(join(dir, 'go.mod'))) return 'go test ./...';
  if (existsSync(join(dir, 'Cargo.toml'))) return 'cargo test';
  return undefined;
}
