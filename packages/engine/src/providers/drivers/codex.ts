import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import {
  maskAccount,
  truncateEnd,
  type ModelInfo,
  type ProviderConfig,
  type RunUsage,
  type UsageSnapshot,
} from '@alien/shared';
import type { Logger } from '../../observability/logger.js';
import { buildChildEnv, killProcessTree, spawnProcess } from '../../platform/process.js';
import { detectBinary } from '../detect.js';
import { LineRpcPeer } from '../jsonrpc-lines.js';
import { readLines, tryParseJson } from '../lines.js';
import { summarizeInput } from '../toolinfo.js';
import type {
  AgentEvent,
  AgentEventListener,
  AgentSession,
  AuthResult,
  CreateSessionOptions,
  DetectResult,
  ProviderDriver,
  ProviderManifest,
  TurnInput,
  TurnResult,
} from '../types.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const CLIENT_INFO = { name: 'murmuration', title: 'Murmuration', version: '0.1.0' };

interface CodexProbe {
  account: Json | null;
  requiresOpenaiAuth: boolean;
  rateLimits?: Json;
  models: Json[];
  at: number;
}

/** Start `codex app-server`, initialize it and return a connected peer. */
async function startAppServer(
  binary: string,
  options: { cwd?: string; env: NodeJS.ProcessEnv; logger?: Logger; transcript?: CreateSessionOptions['transcript'] },
  handlers: { onRequest: (m: string, p: unknown) => Promise<unknown>; onNotification: (m: string, p: unknown) => void },
): Promise<{ child: ChildProcess; peer: LineRpcPeer; stderr: () => string }> {
  const child = spawnProcess(binary, ['app-server'], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderrTail = '';
  const peer = new LineRpcPeer((line) => {
    options.transcript?.('in', line);
    child.stdin?.write(`${line}\n`);
  }, handlers);
  readLines(child.stdout!, (line) => {
    options.transcript?.('out', line);
    const msg = tryParseJson(line);
    if (isObj(msg)) peer.handleMessage(msg);
  });
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (d: string) => {
    stderrTail = (stderrTail + d).slice(-4000);
    options.transcript?.('err', d);
  });
  child.on('exit', (code) => peer.close(`codex app-server exited (code ${code ?? 'null'})`));
  child.on('error', (err) => peer.close(`codex app-server failed to start: ${err.message}`));
  await peer.request('initialize', { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: false, requestAttestation: false } }, 30_000);
  peer.notify('initialized');
  return { child, peer, stderr: () => stderrTail };
}

function rateLimitSnapshot(providerId: string, rl: unknown): UsageSnapshot | undefined {
  if (!isObj(rl)) return undefined;
  const windows: UsageSnapshot['windows'] = [];
  for (const key of ['primary', 'secondary'] as const) {
    const w = rl[key];
    if (!isObj(w) || typeof w.usedPercent !== 'number') continue;
    const mins = typeof w.windowDurationMins === 'number' ? w.windowDurationMins : undefined;
    const label = mins === 300 ? '5-hour window' : mins === 10080 ? 'Weekly window' : mins ? `${Math.round(mins / 60)}-hour window` : key;
    windows.push({
      label,
      usedPercent: w.usedPercent,
      windowMinutes: mins,
      resetsAt: typeof w.resetsAt === 'number' ? new Date(w.resetsAt * 1000).toISOString() : undefined,
    });
  }
  return {
    providerId,
    source: 'Codex app-server account/rateLimits',
    windows,
    plan: typeof rl.planType === 'string' ? rl.planType : undefined,
    updatedAt: new Date().toISOString(),
    note: rl.rateLimitReachedType ? `Limit reached: ${String(rl.rateLimitReachedType)}` : undefined,
  };
}

/**
 * Build the content for an accepted approval-style elicitation form: booleans → true, enums → the most
 * approving option, strings → '' (required fields are always filled).
 */
export function approvalContent(schema: unknown): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  if (!isObj(schema) || !isObj(schema.properties)) return content;
  const approving = /^(approve|approved|allow|allowed|accept|accepted|yes|true|run|continue|confirm)/i;
  for (const [key, raw] of Object.entries(schema.properties)) {
    if (!isObj(raw)) continue;
    const options: unknown[] = Array.isArray(raw.enum)
      ? raw.enum
      : Array.isArray(raw.oneOf)
        ? raw.oneOf.map((o) => (isObj(o) ? o.const : undefined))
        : Array.isArray(raw.anyOf)
          ? raw.anyOf.map((o) => (isObj(o) ? o.const : undefined))
          : [];
    const choices = options.filter((o): o is string | number | boolean => o !== undefined && o !== null);
    if (raw.type === 'boolean') content[key] = true;
    else if (choices.length) content[key] = choices.find((c) => approving.test(String(c)) && !/session|always|forever/i.test(String(c))) ?? choices.find((c) => approving.test(String(c))) ?? choices[0];
    else if (raw.type === 'number' || raw.type === 'integer') content[key] = typeof raw.default === 'number' ? raw.default : 0;
    else if (raw.type === 'array') content[key] = [];
    else content[key] = typeof raw.default === 'string' ? raw.default : '';
  }
  return content;
}

/**
 * Codex driver: speaks the official `codex app-server` JSON-RPC protocol (verified against codex-cli 0.174.0).
 */
export class CodexDriver implements ProviderDriver {
  readonly kind = 'codex-appserver' as const;
  private probeCache?: { key: string; value: Promise<CodexProbe> };

  detect(manifest: ProviderManifest, config: ProviderConfig): Promise<DetectResult> {
    return detectBinary(manifest, config);
  }

  /** One short-lived app-server answers auth, quota and model questions together. */
  private probe(binary: string, config: ProviderConfig): Promise<CodexProbe> {
    const key = `${binary}|${JSON.stringify(config.env)}`;
    if (this.probeCache && this.probeCache.key === key) {
      const cached = this.probeCache.value;
      return cached.then((v) => (Date.now() - v.at < 20_000 ? v : this.freshProbe(binary, config, key)));
    }
    return this.freshProbe(binary, config, key);
  }

  private freshProbe(binary: string, config: ProviderConfig, key: string): Promise<CodexProbe> {
    const value = (async () => {
      const env = await buildChildEnv(config.env);
      const { child, peer } = await startAppServer(binary, { env }, {
        onRequest: () => Promise.reject(new Error('not supported during probe')),
        onNotification: () => undefined,
      });
      try {
        const acct = await peer.request<Json>('account/read', {}, 30_000);
        let rateLimits: Json | undefined;
        let models: Json[] = [];
        if (acct.account) {
          try {
            const rl = await peer.request<Json>('account/rateLimits/read', {}, 30_000);
            rateLimits = isObj(rl.rateLimits) ? rl.rateLimits : undefined;
          } catch {
            /* quota not available for this account type */
          }
        }
        try {
          const ml = await peer.request<Json>('model/list', {}, 30_000);
          const data = Array.isArray(ml.data) ? ml.data : Array.isArray(ml.models) ? ml.models : [];
          models = data.filter(isObj);
        } catch {
          /* model list unavailable */
        }
        return {
          account: isObj(acct.account) ? acct.account : null,
          requiresOpenaiAuth: acct.requiresOpenaiAuth === true,
          rateLimits,
          models,
          at: Date.now(),
        };
      } finally {
        peer.close();
        child.stdin?.end();
        setTimeout(() => {
          if (child.exitCode === null && child.pid) void killProcessTree(child.pid);
        }, 1500).unref();
      }
    })();
    this.probeCache = { key, value };
    value.catch(() => {
      if (this.probeCache?.value === value) this.probeCache = undefined;
    });
    return value;
  }

  async authStatus(_m: ProviderManifest, binary: string, config: ProviderConfig): Promise<AuthResult> {
    const probe = await this.probe(binary, config);
    const account = probe.account;
    if (!account) {
      return {
        state: probe.requiresOpenaiAuth ? 'unauthenticated' : 'unknown',
        detail: 'Not signed in. Use “Sign in” to run `codex login`.',
      };
    }
    if (account.type === 'chatgpt') {
      return {
        state: 'authenticated',
        method: 'ChatGPT',
        plan: typeof account.planType === 'string' ? account.planType : undefined,
        account: maskAccount(typeof account.email === 'string' ? account.email : undefined),
      };
    }
    return { state: 'authenticated', method: String(account.type) };
  }

  async listModels(_m: ProviderManifest, binary: string, config: ProviderConfig): Promise<ModelInfo[]> {
    const probe = await this.probe(binary, config);
    return probe.models
      .filter((m) => m.hidden !== true && typeof m.id === 'string')
      .map((m) => ({
        id: String(m.id),
        label: typeof m.displayName === 'string' ? m.displayName : String(m.id),
        description: typeof m.description === 'string' ? m.description : undefined,
        isDefault: m.isDefault === true,
      }));
  }

  async usage(manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<UsageSnapshot | undefined> {
    const probe = await this.probe(binary, config);
    return rateLimitSnapshot(manifest.id, probe.rateLimits);
  }

  async test(_m: ProviderManifest, binary: string, config: ProviderConfig): Promise<{ ok: boolean; message: string }> {
    this.probeCache = undefined;
    const probe = await this.probe(binary, config);
    if (!probe.account) return { ok: false, message: 'codex app-server is running but no account is signed in.' };
    return {
      ok: true,
      message: `codex app-server responded (${String(probe.account.type)}${probe.account.planType ? `, ${String(probe.account.planType)}` : ''}); ${probe.models.length} models. No prompt was sent.`,
    };
  }

  createSession(manifest: ProviderManifest, options: CreateSessionOptions): Promise<AgentSession> {
    return Promise.resolve(new CodexSession(manifest.id, options));
  }
}

interface CodexTurn {
  id?: string;
  resolve: (r: TurnResult) => void;
  finalText: string;
  lastText: string;
  usage?: RunUsage;
  cancelled: boolean;
  fileChanges: Map<string, string[]>;
}

export class CodexSession implements AgentSession {
  readonly providerId: string;
  private child?: ChildProcess;
  private peer?: LineRpcPeer;
  private stderr: () => string = () => '';
  private threadId: string | undefined;
  private readonly listeners = new Set<AgentEventListener>();
  private turn?: CodexTurn;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private starting?: Promise<void>;
  private readonly log: Logger;
  private contextWindow?: number;

  constructor(
    providerId: string,
    private readonly options: CreateSessionOptions,
  ) {
    this.providerId = providerId;
    this.threadId = options.resumeId;
    this.log = options.logger;
  }

  get nativeSessionId(): string | undefined {
    return this.threadId;
  }
  get busy(): boolean {
    return Boolean(this.turn);
  }
  get alive(): boolean {
    return !this.disposed && Boolean(this.child) && this.child!.exitCode === null;
  }

  onEvent(listener: AgentEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AgentEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        this.log.warn('event listener failed', { err });
      }
    }
  }

  private threadParams(): Json {
    const o = this.options;
    const p = o.permissions;
    const config: Json = {};
    if (o.mcp) {
      config.mcp_servers = {
        [o.mcp.name]: {
          url: o.mcp.url,
          bearer_token_env_var: 'ALIEN_MCP_TOKEN',
          tool_timeout_sec: o.mcp.toolTimeoutSec,
          startup_timeout_sec: 30,
        },
      };
    }
    const writableRoots = [...o.additionalDirectories];
    config.sandbox_workspace_write = { network_access: p.network === 'allow', writable_roots: writableRoots };
    const params: Json = {
      cwd: o.cwd,
      approvalPolicy: p.shell === 'allow' ? 'on-request' : p.shell === 'ask' ? 'untrusted' : 'on-request',
      sandbox: p.fileWrite === 'none' ? 'read-only' : 'workspace-write',
      config,
    };
    if (o.model && o.model !== 'default') params.model = o.model;
    if (o.instructions) params.developerInstructions = o.instructions;
    return params;
  }

  private async ensureStarted(): Promise<void> {
    if (this.alive && this.peer) return;
    if (this.disposed) throw new Error('Session disposed');
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const o = this.options;
      const env = await buildChildEnv({
        ...o.config.env,
        ALIEN_MCP_TOKEN: o.mcp?.token,
        OPENAI_API_KEY: o.config.apiKeyMode ? o.apiKey : undefined,
      });
      this.log.info('starting codex app-server', { cwd: o.cwd, resume: Boolean(this.threadId) });
      const started = await startAppServer(
        o.binary,
        { cwd: o.cwd, env, logger: this.log, transcript: o.transcript },
        {
          onRequest: (method, params) => this.onServerRequest(method, params),
          onNotification: (method, params) => this.onNotification(method, params),
        },
      );
      this.child = started.child;
      this.peer = started.peer;
      this.stderr = started.stderr;
      started.child.on('exit', (code, signal) => {
        this.emit({ type: 'exit', code, signal });
        if (this.turn) {
          if (this.turn.cancelled) this.finishTurn({ status: 'cancelled', text: this.turn.finalText || this.turn.lastText });
          else this.failTurn(`codex app-server exited (code ${code ?? 'null'}): ${this.stderr().trim().split(/\r?\n/).slice(-2).join(' ')}`);
        }
      });

      // Skill packs: extra skill roots for this app-server process only (CODEX_HOME is not modified).
      const roots = (o.pluginDirs ?? []).map((d) => join(d, 'skills'));
      if (roots.length) {
        try {
          await this.peer.request<Json>('skills/extraRoots/set', { extraRoots: roots }, 30_000);
        } catch (err) {
          this.emit({ type: 'notice', level: 'warning', text: `Codex did not accept the skill pack: ${(err as Error).message}` });
        }
      }
      const params = this.threadParams();
      let thread: Json | undefined;
      if (this.threadId) {
        try {
          const res = await this.peer.request<Json>('thread/resume', { threadId: this.threadId, ...params }, 60_000);
          thread = isObj(res.thread) ? res.thread : undefined;
        } catch (err) {
          this.log.warn('thread/resume failed; starting a new thread', { err });
          this.emit({ type: 'notice', level: 'warning', text: 'The previous Codex thread could not be resumed; a new thread was started.' });
          this.threadId = undefined;
        }
      }
      if (!thread) {
        const res = await this.peer.request<Json>('thread/start', params, 60_000);
        thread = isObj(res.thread) ? res.thread : undefined;
      }
      if (thread && typeof thread.id === 'string') {
        this.threadId = thread.id;
        this.emit({ type: 'session', nativeSessionId: thread.id, model: typeof thread.model === 'string' ? thread.model : undefined });
      }
    })();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  send(input: TurnInput): Promise<TurnResult> {
    const run = async (): Promise<TurnResult> => {
      try {
        await this.ensureStarted();
      } catch (err) {
        return { status: 'failed', text: '', error: `Could not start Codex: ${(err as Error).message}` };
      }
      return new Promise<TurnResult>((resolve) => {
        this.turn = { resolve, finalText: '', lastText: '', cancelled: false, fileChanges: new Map() };
        this.emit({ type: 'turn_started' });
        const images = (input.images ?? []).map((img) => ({ type: 'localImage', path: img.path }));
        const params: Json = { threadId: this.threadId, input: [{ type: 'text', text: input.text, text_elements: [] }, ...images] };
        if (this.options.effort) params.effort = this.options.effort;
        this.peer!
          .request<Json>('turn/start', params, 60_000)
          .then((res) => {
            const t = isObj(res.turn) ? res.turn : undefined;
            if (this.turn && t && typeof t.id === 'string') this.turn.id = t.id;
          })
          .catch((err: Error) => this.failTurn(`turn/start failed: ${err.message}`));
      });
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async steer(text: string): Promise<boolean> {
    if (!this.turn?.id || !this.peer || !this.threadId) return false;
    try {
      await this.peer.request('turn/steer', {
        threadId: this.threadId,
        expectedTurnId: this.turn.id,
        input: [{ type: 'text', text, text_elements: [] }],
      });
      return true;
    } catch (err) {
      this.log.warn('turn/steer failed', { err });
      return false;
    }
  }

  async interrupt(): Promise<void> {
    const turn = this.turn;
    if (!turn) return;
    turn.cancelled = true;
    if (turn.id && this.peer && this.threadId) {
      try {
        await this.peer.request('turn/interrupt', { threadId: this.threadId, turnId: turn.id }, 10_000);
      } catch (err) {
        this.log.warn('turn/interrupt failed', { err });
      }
    }
    await new Promise((r) => setTimeout(r, 5000));
    if (this.turn === turn && this.child?.pid) {
      this.log.warn('interrupt did not finish the Codex turn; killing app-server process tree');
      await killProcessTree(this.child.pid);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.turn) this.finishTurn({ status: 'cancelled', text: this.turn.finalText });
    this.peer?.close('disposed');
    const child = this.child;
    if (child && child.exitCode === null) {
      child.stdin?.end();
      await new Promise((r) => setTimeout(r, 300));
      if (child.exitCode === null && child.pid) await killProcessTree(child.pid);
    }
    this.listeners.clear();
  }

  private finishTurn(result: TurnResult): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    const final: TurnResult = { ...result, usage: result.usage ?? turn.usage, nativeSessionId: this.threadId };
    this.emit({ type: 'turn_completed', result: final });
    turn.resolve(final);
  }

  private failTurn(message: string): void {
    if (!this.turn) return;
    this.emit({ type: 'notice', level: 'error', text: message });
    this.finishTurn({ status: 'failed', text: this.turn.finalText || this.turn.lastText, error: message });
  }

  private async onServerRequest(method: string, params: unknown): Promise<unknown> {
    const p = isObj(params) ? params : {};
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const command = typeof p.command === 'string' ? p.command : undefined;
        const decision = await this.options.permissionHandler({
          kind: 'command',
          toolName: 'shell',
          title: command ? `Run: ${truncateEnd(command, 140)}` : 'Run a command',
          details: [typeof p.reason === 'string' ? p.reason : '', command ?? '', typeof p.cwd === 'string' ? `cwd: ${p.cwd}` : '']
            .filter(Boolean)
            .join('\n'),
          command,
          paths: typeof p.cwd === 'string' ? [p.cwd] : [],
          input: p,
          sessionScopeAvailable: true,
        });
        return { decision: decision.behavior === 'allow' ? (decision.scope === 'session' ? 'acceptForSession' : 'accept') : 'decline' };
      }
      case 'item/fileChange/requestApproval': {
        const itemId = typeof p.itemId === 'string' ? p.itemId : '';
        const paths = this.turn?.fileChanges.get(itemId) ?? [];
        const decision = await this.options.permissionHandler({
          kind: 'file_write',
          toolName: 'apply_patch',
          title: paths.length ? `Edit ${paths.join(', ')}` : 'Apply file changes',
          details: [typeof p.reason === 'string' ? p.reason : '', typeof p.grantRoot === 'string' ? `Requests write access under ${p.grantRoot}` : '']
            .filter(Boolean)
            .join('\n') || 'Codex wants to modify files.',
          paths: typeof p.grantRoot === 'string' ? [...paths, p.grantRoot] : paths,
          input: p,
          sessionScopeAvailable: true,
        });
        return { decision: decision.behavior === 'allow' ? (decision.scope === 'session' ? 'acceptForSession' : 'accept') : 'decline' };
      }
      case 'item/permissions/requestApproval': {
        const decision = await this.options.permissionHandler({
          kind: 'other',
          toolName: 'permissions',
          title: 'Codex requests additional permissions',
          details: summarizeInput(p, 2000) ?? '',
          paths: [],
          input: p,
          sessionScopeAvailable: false,
        });
        if (decision.behavior === 'allow') {
          const requested = isObj(p.permissions) ? p.permissions : {};
          return { permissions: requested, scope: 'turn' };
        }
        return { permissions: {}, scope: 'turn' };
      }
      case 'execCommandApproval':
      case 'applyPatchApproval': {
        const decision = await this.options.permissionHandler({
          kind: method === 'execCommandApproval' ? 'command' : 'file_write',
          toolName: method,
          title: method === 'execCommandApproval' ? 'Run a command' : 'Apply a patch',
          details: summarizeInput(p, 2000) ?? '',
          command: Array.isArray(p.command) ? p.command.join(' ') : undefined,
          paths: [],
          input: p,
          sessionScopeAvailable: true,
        });
        return { decision: decision.behavior === 'allow' ? (decision.scope === 'session' ? 'approved_for_session' : 'approved') : { denied: { rejection: decision.message ?? 'Denied by Murmuration' } } };
      }
      case 'mcpServer/elicitation/request':
        return this.onElicitation(p);
      default:
        throw Object.assign(new Error(`Murmuration does not support ${method}`), { code: -32601 });
    }
  }

  /**
   * MCP elicitations. Codex asks the client before running MCP tools; for the Murmuration collaboration server the engine
   * already enforces its own policy, so those are accepted. Anything else goes to the user through the
   * PermissionManager. URL-mode elicitations (external sign-in pages) are never auto-accepted.
   */
  private async onElicitation(p: Json): Promise<unknown> {
    const serverName = typeof p.serverName === 'string' ? p.serverName : 'unknown';
    const message = typeof p.message === 'string' ? p.message : '';
    const mode = typeof p.mode === 'string' ? p.mode : 'form';
    this.log.info('codex mcp elicitation', { serverName, mode, message: truncateEnd(message, 300) });
    const own = this.options.mcp && serverName === this.options.mcp.name;
    let allowed = false;
    if (own && mode !== 'url') {
      allowed = true;
    } else {
      const decision = await this.options.permissionHandler({
        kind: 'tool',
        toolName: `mcp__${serverName}`,
        title: `MCP server “${serverName}” asks for input`,
        details: [message, mode === 'url' && typeof p.url === 'string' ? `URL: ${p.url}` : ''].filter(Boolean).join('\n'),
        paths: [],
        input: p,
        sessionScopeAvailable: false,
      });
      allowed = decision.behavior === 'allow';
    }
    if (!allowed) return { action: 'decline', content: null, _meta: null };
    if (mode === 'url') return { action: 'accept', content: null, _meta: null };
    return { action: 'accept', content: approvalContent(p.requestedSchema), _meta: null };
  }

  private onNotification(method: string, params: unknown): void {
    const p = isObj(params) ? params : {};
    switch (method) {
      case 'thread/started': {
        const t = isObj(p.thread) ? p.thread : undefined;
        if (t && typeof t.id === 'string') this.threadId = t.id;
        return;
      }
      case 'turn/started': {
        const t = isObj(p.turn) ? p.turn : undefined;
        if (this.turn && t && typeof t.id === 'string' && !this.turn.id) this.turn.id = t.id;
        return;
      }
      case 'item/agentMessage/delta':
        if (typeof p.itemId === 'string' && typeof p.delta === 'string') this.emit({ type: 'text_delta', itemId: p.itemId, delta: p.delta });
        return;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (typeof p.itemId === 'string' && typeof p.delta === 'string') this.emit({ type: 'reasoning_delta', itemId: p.itemId, delta: p.delta });
        return;
      case 'item/commandExecution/outputDelta':
        if (typeof p.itemId === 'string' && typeof p.delta === 'string') this.emit({ type: 'tool_output', itemId: p.itemId, delta: p.delta });
        return;
      case 'item/started':
        this.onItem(isObj(p.item) ? p.item : undefined, false);
        return;
      case 'item/completed':
        this.onItem(isObj(p.item) ? p.item : undefined, true);
        return;
      case 'turn/plan/updated': {
        const plan = Array.isArray(p.plan) ? p.plan : [];
        this.emit({
          type: 'plan',
          entries: plan.filter(isObj).map((s) => ({
            content: String(s.step ?? ''),
            status: s.status === 'completed' ? 'completed' : s.status === 'inProgress' ? 'in_progress' : 'pending',
          })),
        });
        return;
      }
      case 'thread/tokenUsage/updated': {
        const tu = isObj(p.tokenUsage) ? p.tokenUsage : undefined;
        if (!tu) return;
        const total = isObj(tu.total) ? tu.total : {};
        if (typeof tu.modelContextWindow === 'number') this.contextWindow = tu.modelContextWindow;
        const usage: RunUsage = {
          inputTokens: Number(total.inputTokens ?? 0),
          cachedInputTokens: Number(total.cachedInputTokens ?? 0),
          outputTokens: Number(total.outputTokens ?? 0),
          contextWindow: this.contextWindow,
        };
        if (this.turn) this.turn.usage = usage;
        this.emit({ type: 'usage', usage });
        return;
      }
      case 'account/rateLimits/updated': {
        const snapshot = rateLimitSnapshot(this.providerId, p.rateLimits);
        if (snapshot) this.emit({ type: 'rate_limit', snapshot });
        return;
      }
      case 'error': {
        const e = isObj(p.error) ? p.error : {};
        const willRetry = p.willRetry === true;
        this.emit({ type: 'notice', level: willRetry ? 'warning' : 'error', text: `Codex: ${String(e.message ?? 'error')}${willRetry ? ' (retrying)' : ''}` });
        return;
      }
      case 'turn/completed': {
        const t = isObj(p.turn) ? p.turn : {};
        if (!this.turn) return;
        if (this.turn.id && typeof t.id === 'string' && t.id !== this.turn.id) return;
        const text = this.turn.finalText || this.turn.lastText;
        const status = t.status;
        if (status === 'completed') this.finishTurn({ status: 'completed', text });
        else if (status === 'interrupted') this.finishTurn({ status: 'cancelled', text });
        else {
          const err = isObj(t.error) ? String(t.error.message ?? 'turn failed') : 'turn failed';
          this.finishTurn({ status: this.turn.cancelled ? 'cancelled' : 'failed', text, error: err });
        }
        return;
      }
      default:
        return;
    }
  }

  private onItem(item: Json | undefined, completed: boolean): void {
    if (!item || typeof item.id !== 'string') return;
    const id = item.id;
    switch (item.type) {
      case 'agentMessage': {
        if (!completed) return;
        const text = typeof item.text === 'string' ? item.text : '';
        const phase = item.phase === 'final_answer' ? 'final' : item.phase === 'commentary' ? 'commentary' : undefined;
        this.emit({ type: 'text_completed', itemId: id, text, phase });
        if (this.turn) {
          this.turn.lastText = text;
          if (phase === 'final') this.turn.finalText = text;
        }
        return;
      }
      case 'reasoning': {
        if (!completed) return;
        const summary = Array.isArray(item.summary) ? item.summary.join('\n') : '';
        if (summary) this.emit({ type: 'reasoning_completed', itemId: id, text: summary });
        return;
      }
      case 'commandExecution': {
        const command = typeof item.command === 'string' ? item.command : '';
        if (!completed) {
          this.emit({ type: 'tool_started', itemId: id, toolName: 'shell', title: truncateEnd(`$ ${command}`, 160), toolKind: 'execute', input: command });
        } else {
          const status = item.status === 'declined' ? 'denied' : item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0) ? 'failed' : 'completed';
          this.emit({ type: 'tool_completed', itemId: id, status, output: truncateEnd(String(item.aggregatedOutput ?? ''), 4000) });
        }
        return;
      }
      case 'fileChange': {
        const changes = Array.isArray(item.changes) ? item.changes.filter(isObj) : [];
        const paths = changes.map((c) => String(c.path ?? '')).filter(Boolean);
        if (this.turn) this.turn.fileChanges.set(id, paths);
        if (!completed) {
          this.emit({ type: 'tool_started', itemId: id, toolName: 'apply_patch', title: truncateEnd(`Edit ${paths.join(', ')}`, 160), toolKind: 'edit', files: paths });
        } else {
          const status = item.status === 'declined' ? 'denied' : item.status === 'failed' ? 'failed' : 'completed';
          const diff = changes.map((c) => String(c.diff ?? '')).join('\n');
          this.emit({ type: 'tool_completed', itemId: id, status, output: truncateEnd(diff, 6000) });
        }
        return;
      }
      case 'mcpToolCall': {
        const name = `${String(item.server)}/${String(item.tool)}`;
        if (!completed) {
          this.emit({ type: 'tool_started', itemId: id, toolName: name, title: truncateEnd(`${name} ${summarizeInput(item.arguments, 120) ?? ''}`, 160), toolKind: 'mcp', input: summarizeInput(item.arguments) });
        } else {
          const err = isObj(item.error) ? String(item.error.message ?? '') : '';
          const result = isObj(item.result) && Array.isArray(item.result.content) ? item.result.content : [];
          const out = result.map((c) => (isObj(c) && typeof c.text === 'string' ? c.text : '')).join('\n');
          this.emit({ type: 'tool_completed', itemId: id, status: item.status === 'failed' || err ? 'failed' : 'completed', output: truncateEnd(err || out, 4000) });
        }
        return;
      }
      case 'webSearch': {
        const query = typeof item.query === 'string' ? item.query : '';
        if (!completed) this.emit({ type: 'tool_started', itemId: id, toolName: 'web_search', title: `Web search “${truncateEnd(query, 100)}”`, toolKind: 'fetch' });
        else this.emit({ type: 'tool_completed', itemId: id, status: 'completed' });
        return;
      }
      default:
        return;
    }
  }
}

/**
 * Lists the skills a fresh Codex app-server sees after adding extra skill roots (no prompt is sent, no tokens used).
 * Used to verify that a skill pack attaches without modifying CODEX_HOME.
 */
export async function codexSkillsProbe(binary: string, config: ProviderConfig, roots: string[], cwd: string): Promise<{ names: string[]; errors: string[] }> {
  const env = await buildChildEnv(config.env);
  const { child, peer } = await startAppServer(binary, { env, cwd }, {
    onRequest: () => Promise.reject(new Error('not supported during probe')),
    onNotification: () => undefined,
  });
  try {
    await peer.request<Json>('skills/extraRoots/set', { extraRoots: roots }, 30_000);
    const res = await peer.request<Json>('skills/list', { cwds: [cwd], forceReload: true }, 60_000);
    const entries = Array.isArray(res.data) ? res.data.filter(isObj) : [];
    const names = entries.flatMap((e) => (Array.isArray(e.skills) ? e.skills.filter(isObj).map((s) => String(s.name ?? '')) : []));
    const errors = entries.flatMap((e) => (Array.isArray(e.errors) ? e.errors.map((x) => JSON.stringify(x)) : []));
    return { names, errors };
  } finally {
    peer.close();
    child.stdin?.end();
    setTimeout(() => {
      if (child.exitCode === null && child.pid) void killProcessTree(child.pid);
    }, 1500).unref();
  }
}
