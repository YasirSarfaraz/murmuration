import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client as acpClient, ndJsonStream, PROTOCOL_VERSION, type ClientConnection } from '@agentclientprotocol/sdk';
import type * as acp from '@agentclientprotocol/sdk';
import { truncateEnd, type ModelInfo, type ProviderConfig, type RunUsage, type ToolKind, type UsageSnapshot } from '@alien/shared';
import type { Logger } from '../../observability/logger.js';
import { buildChildEnv, IS_WINDOWS, killProcessTree, runCommand, spawnProcess } from '../../platform/process.js';
import { detectBinary } from '../detect.js';
import { stringifyToolOutput, summarizeInput } from '../toolinfo.js';
import type {
  AgentEvent,
  AgentEventListener,
  AgentSession,
  AuthResult,
  CreateSessionOptions,
  DetectResult,
  McpAttachment,
  PermissionDecision,
  ProviderDriver,
  ProviderManifest,
  TurnInput,
  TurnResult,
} from '../types.js';

const CLIENT_INFO = { name: 'murmuration', title: 'Murmuration', version: '0.1.0' };

/** Optional stdio MCP bridge for agents without HTTP MCP support (set by the engine at startup). */
export interface StdioBridgeSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}
let stdioBridgeFactory: ((mcp: McpAttachment) => StdioBridgeSpec) | undefined;
export function setAcpStdioBridgeFactory(factory: (mcp: McpAttachment) => StdioBridgeSpec): void {
  stdioBridgeFactory = factory;
}

interface AcpProcess {
  child: ChildProcess;
  connection: ClientConnection;
  init: acp.InitializeResponse;
  stderr: () => string;
}

type UpdateHandler = (notification: acp.SessionNotification) => void;
type PermissionRouter = (request: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>;

async function startAcpAgent(
  binary: string,
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; logger: Logger; transcript?: CreateSessionOptions['transcript'] },
  routes: { onUpdate: UpdateHandler; onPermission: PermissionRouter },
): Promise<AcpProcess> {
  const child = spawnProcess(binary, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderrTail = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (d: string) => {
    stderrTail = (stderrTail + d).slice(-4000);
    options.transcript?.('err', d);
  });
  const spawnError = new Promise<never>((_, reject) => {
    child.once('error', (err) => reject(new Error(`Could not start ${binary}: ${err.message}`)));
    child.once('exit', (code) => reject(new Error(`Agent exited during startup (code ${code ?? 'null'}): ${stderrTail.trim().slice(-300)}`)));
  });
  const output = Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>;
  const input = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>;
  const app = acpClient({ name: 'murmuration' })
    .onNotification('session/update', ({ params }) => routes.onUpdate(params))
    .onRequest('session/request_permission', ({ params }) => routes.onPermission(params));
  const connection = app.connect(ndJsonStream(output, input));
  const initParams: acp.InitializeRequest = {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: CLIENT_INFO,
  };
  const init: acp.InitializeResponse = await Promise.race([connection.agent.request('initialize', initParams), spawnError]);
  spawnError.catch(() => undefined);
  return { child, connection, init, stderr: () => stderrTail };
}

/** Agents name the command field differently (command, CommandLine, cmd); arrays are joined. */
function commandFromInput(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const key of ['command', 'CommandLine', 'commandLine', 'cmd']) {
    const v = input[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(' ');
  }
  return undefined;
}

function acpToolKind(kind: acp.ToolKind | null | undefined): ToolKind {
  switch (kind) {
    case 'read':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'search':
      return 'search';
    case 'execute':
      return 'execute';
    case 'fetch':
      return 'fetch';
    case 'think':
      return 'think';
    default:
      return 'other';
  }
}

function toolContentText(content: acp.ToolCallContent[] | null | undefined): string {
  if (!content) return '';
  return content
    .map((c) => {
      if (c.type === 'content' && c.content.type === 'text') return c.content.text;
      if (c.type === 'diff') return `--- ${c.path}\n${c.newText.slice(0, 2000)}`;
      if (c.type === 'terminal') return `[terminal ${c.terminalId}]`;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Generic Agent Client Protocol driver (Gemini CLI `--acp`, Antigravity `agy acp`, OpenCode `opencode acp`, custom).
 */
export class AcpDriver implements ProviderDriver {
  readonly kind = 'acp' as const;

  constructor(private readonly logger: Logger) {}

  detect(manifest: ProviderManifest, config: ProviderConfig): Promise<DetectResult> {
    return detectBinary(manifest, config);
  }

  async authStatus(manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<AuthResult> {
    if (manifest.authProbe === 'credential-manager' && manifest.credentialTarget && IS_WINDOWS) {
      // `cmdkey /list:<target>` reports whether the entry exists without revealing the stored secret.
      const target = `${manifest.credentialTarget.service}:${manifest.credentialTarget.account}`;
      const res = await runCommand('cmdkey', [`/list:${target}`], { timeoutMs: 10_000 });
      if (res.stdout.toLowerCase().includes(target.toLowerCase())) {
        // A successful quota query is stronger evidence that the stored sign-in still works.
        const usage = manifest.cliUsage ? await this.usage(manifest, binary, config).catch(() => undefined) : undefined;
        return { state: 'authenticated', method: usage ? 'Google sign-in (verified by a quota query)' : 'Google sign-in (Credential Manager entry present)' };
      }
      return { state: 'unauthenticated', detail: 'No stored sign-in found. Use “Sign in” to run the CLI’s own Google sign-in.' };
    }
    if (manifest.authProbe !== 'acp') return { state: 'unknown' };
    const dir = mkdtempSync(join(tmpdir(), 'alien-acp-'));
    let proc: AcpProcess | undefined;
    try {
      proc = await startAcpAgent(binary, [...manifest.launchArgs, ...config.extraArgs], { cwd: dir, env: await buildChildEnv(config.env), logger: this.logger }, {
        onUpdate: () => undefined,
        onPermission: () => Promise.resolve({ outcome: { outcome: 'cancelled' } }),
      });
      if (proc.init.agentCapabilities?.auth?.status) {
        const status = await proc.connection.agent.request('auth/status', {});
        const state = String(status.state);
        return {
          state: state === 'authenticated' ? 'authenticated' : state === 'unauthenticated' ? 'unauthenticated' : 'unknown',
          method: 'ACP auth/status',
        };
      }
      const methods = proc.init.authMethods ?? [];
      return {
        state: 'unknown',
        detail: methods.length
          ? `The agent reports sign-in methods (${methods.map((m) => m.name).join(', ')}) but no status query. Use “Test connection”.`
          : 'The agent does not expose an authentication status query.',
      };
    } catch (err) {
      return { state: 'error', detail: truncateEnd((err as Error).message, 300) };
    } finally {
      if (proc) await closeAcp(proc);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Quota from a declared CLI subcommand ("label<TAB>kind<TAB>NN%<TAB>resetISO" lines). */
  async usage(manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<UsageSnapshot | undefined> {
    if (!manifest.cliUsage) return undefined;
    const res = await runCommand(binary, manifest.cliUsage.args, { timeoutMs: 45_000, env: await buildChildEnv(config.env) });
    if (res.code !== 0) return undefined;
    const windows = parseCliUsage(res.stdout, manifest.cliUsage.percentMeans);
    if (!windows.length) return undefined;
    return { providerId: manifest.id, source: `${manifest.displayName} \`${manifest.cliUsage.args.join(' ')}\``, windows, updatedAt: new Date().toISOString() };
  }

  async listModels(manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<ModelInfo[]> {
    if (manifest.cliModels) {
      const res = await runCommand(binary, manifest.cliModels.args, { timeoutMs: 45_000, env: await buildChildEnv(config.env) });
      const models = parseCliModels(res.stdout);
      if (models.length) return models;
    }
    const dir = mkdtempSync(join(tmpdir(), 'alien-acp-'));
    let proc: AcpProcess | undefined;
    try {
      proc = await startAcpAgent(binary, [...manifest.launchArgs, ...config.extraArgs], { cwd: dir, env: await buildChildEnv(config.env), logger: this.logger }, {
        onUpdate: () => undefined,
        onPermission: () => Promise.resolve({ outcome: { outcome: 'cancelled' } }),
      });
      const session = await proc.connection.agent.request('session/new', { cwd: dir, mcpServers: [] });
      return modelOptions(session.configOptions);
    } catch {
      return [];
    } finally {
      if (proc) await closeAcp(proc);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async test(manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<{ ok: boolean; message: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'alien-acp-'));
    let proc: AcpProcess | undefined;
    try {
      proc = await startAcpAgent(binary, [...manifest.launchArgs, ...config.extraArgs], { cwd: dir, env: await buildChildEnv(config.env), logger: this.logger }, {
        onUpdate: () => undefined,
        onPermission: () => Promise.resolve({ outcome: { outcome: 'cancelled' } }),
      });
      const info = proc.init.agentInfo;
      const session = await proc.connection.agent.request('session/new', { cwd: dir, mcpServers: [] });
      return {
        ok: true,
        message: `${info?.title ?? info?.name ?? manifest.displayName} ${info?.version ?? ''} speaks ACP v${proc.init.protocolVersion}; session ${session.sessionId} created. No prompt was sent.`,
      };
    } catch (err) {
      return { ok: false, message: truncateEnd((err as Error).message, 400) };
    } finally {
      if (proc) await closeAcp(proc);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  createSession(manifest: ProviderManifest, options: CreateSessionOptions): Promise<AgentSession> {
    return Promise.resolve(new AcpSession(manifest, options));
  }
}

/** Parse "id<TAB>label" lines (non-matching lines such as progress messages are ignored). */
export function parseCliModels(stdout: string): ModelInfo[] {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.split('\t'))
    .filter((cols) => cols.length >= 2 && /^[\w.:/-]+$/.test(cols[0]!.trim()))
    .map(([id, label]) => ({ id: id!.trim(), label: (label ?? id!).trim() }));
}

/** Parse "label<TAB>kind<TAB>NN%<TAB>resetISO" quota lines. */
export function parseCliUsage(stdout: string, percentMeans: 'remaining' | 'used'): UsageSnapshot['windows'] {
  const out: UsageSnapshot['windows'] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cols = line.split('\t').map((c) => c.trim());
    const pctIndex = cols.findIndex((c) => /^\d+(\.\d+)?%$/.test(c));
    if (pctIndex < 0) continue;
    const pct = Number(cols[pctIndex]!.replace('%', ''));
    const reset = cols.slice(pctIndex + 1).find((c) => !Number.isNaN(Date.parse(c)));
    const label = cols.slice(0, pctIndex).filter(Boolean).join(' · ') || 'Quota';
    out.push({
      label: label.replace(/\s*·\s*(Weekly )?Limit Remaining/i, '').trim() + (/weekly/i.test(label) ? ' (weekly)' : ''),
      usedPercent: percentMeans === 'remaining' ? Math.max(0, Math.round((100 - pct) * 10) / 10) : pct,
      resetsAt: reset ? new Date(reset).toISOString() : undefined,
    });
  }
  return out;
}

function modelOptions(configOptions: acp.SessionConfigOption[] | null | undefined): ModelInfo[] {
  const model = (configOptions ?? []).find((o) => o.category === 'model' || o.id === 'model');
  if (!model || model.type !== 'select') return [];
  const raw = (model as unknown as { options?: unknown[]; currentValue?: string }).options ?? [];
  const current = (model as unknown as { currentValue?: string }).currentValue;
  const out: ModelInfo[] = [];
  const visit = (o: unknown) => {
    if (!o || typeof o !== 'object') return;
    const r = o as Record<string, unknown>;
    if (Array.isArray(r.options)) r.options.forEach(visit);
    else if (typeof r.value === 'string') out.push({ id: r.value, label: typeof r.name === 'string' ? r.name : r.value, isDefault: r.value === current });
  };
  raw.forEach(visit);
  return out;
}

async function closeAcp(proc: AcpProcess): Promise<void> {
  try {
    proc.connection.close();
  } catch {
    /* ignore */
  }
  proc.child.stdin?.end();
  await new Promise((r) => setTimeout(r, 200));
  if (proc.child.exitCode === null && proc.child.pid) await killProcessTree(proc.child.pid);
}

interface AcpTurn {
  resolve: (r: TurnResult) => void;
  texts: Map<string, string>;
  order: string[];
  usage?: RunUsage;
  cancelled: boolean;
  chunkIndex: number;
}

export class AcpSession implements AgentSession {
  readonly providerId: string;
  private proc?: AcpProcess;
  private sessionId: string | undefined;
  private readonly listeners = new Set<AgentEventListener>();
  private turn?: AcpTurn;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private pendingInstructions?: string;
  private turnCounter = 0;
  private readonly log: Logger;

  constructor(
    private readonly manifest: ProviderManifest,
    private readonly options: CreateSessionOptions,
  ) {
    this.providerId = manifest.id;
    this.sessionId = options.resumeId;
    this.log = options.logger;
  }

  get nativeSessionId(): string | undefined {
    return this.sessionId;
  }
  get busy(): boolean {
    return Boolean(this.turn);
  }
  get alive(): boolean {
    return !this.disposed && Boolean(this.proc) && this.proc!.child.exitCode === null;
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

  private mcpServers(init: acp.InitializeResponse): acp.McpServer[] {
    const mcp = this.options.mcp;
    if (!mcp) return [];
    if (init.agentCapabilities?.mcpCapabilities?.http) {
      return [{ type: 'http', name: mcp.name, url: mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }] }];
    }
    if (stdioBridgeFactory) {
      const spec = stdioBridgeFactory(mcp);
      return [{ name: mcp.name, command: spec.command, args: spec.args, env: Object.entries(spec.env).map(([name, value]) => ({ name, value })) }];
    }
    this.emit({ type: 'notice', level: 'warning', text: `${this.manifest.displayName} does not support HTTP MCP servers; collaboration tools are unavailable to it.` });
    return [];
  }

  private async ensureStarted(): Promise<void> {
    if (this.alive && this.sessionId) return;
    if (this.disposed) throw new Error('Session disposed');
    const o = this.options;
    const env = await buildChildEnv({ ...this.manifest.launchEnv, ...o.config.env });
    this.proc = await startAcpAgent(o.binary, [...this.manifest.launchArgs, ...o.config.extraArgs], { cwd: o.cwd, env, logger: this.log, transcript: o.transcript }, {
      onUpdate: (n) => this.onUpdate(n),
      onPermission: (r) => this.onPermission(r),
    });
    const proc = this.proc;
    proc.child.on('exit', (code, signal) => {
      this.emit({ type: 'exit', code, signal });
      if (this.turn) {
        if (this.turn.cancelled) this.finishTurn('cancelled');
        else this.failTurn(`${this.manifest.displayName} exited (code ${code ?? 'null'}): ${proc.stderr().trim().slice(-300)}`);
      }
    });
    const caps = proc.init.agentCapabilities;
    const mcpServers = this.mcpServers(proc.init);
    const supportsSystemPrompt = Boolean(caps?.sessionCapabilities?.systemPrompt);
    const systemPrompt = o.instructions && supportsSystemPrompt ? { mode: 'append' as acp.SystemPromptMode, content: [{ type: 'text' as const, text: o.instructions }] } : undefined;
    let loaded = false;
    if (this.sessionId && caps?.loadSession) {
      try {
        await proc.connection.agent.request('session/load', { sessionId: this.sessionId, cwd: o.cwd, mcpServers, ...(systemPrompt ? { systemPrompt } : {}) });
        loaded = true;
      } catch (err) {
        this.log.warn('session/load failed; starting a new ACP session', { err });
        this.emit({ type: 'notice', level: 'warning', text: 'The previous session could not be loaded; a new one was started.' });
      }
    }
    if (!loaded) {
      const newParams: acp.NewSessionRequest = { cwd: o.cwd, mcpServers };
      if (o.additionalDirectories.length && caps?.sessionCapabilities?.additionalDirectories) newParams.additionalDirectories = o.additionalDirectories;
      if (systemPrompt) newParams.systemPrompt = systemPrompt;
      const res: acp.NewSessionResponse = await proc.connection.agent.request('session/new', newParams);
      this.sessionId = res.sessionId;
      if (o.instructions && !supportsSystemPrompt) this.pendingInstructions = o.instructions;
      await this.applyModel(res.configOptions);
    }
    if (this.sessionId) this.emit({ type: 'session', nativeSessionId: this.sessionId });
  }

  private async applyModel(configOptions: acp.SessionConfigOption[] | null | undefined): Promise<void> {
    const model = this.options.model;
    if (!model || model === 'default' || !this.proc || !this.sessionId) return;
    const option = (configOptions ?? []).find((o) => o.category === 'model' || o.id === 'model');
    if (!option) return;
    try {
      await this.proc.connection.agent.request('session/set_config_option', { sessionId: this.sessionId, configId: option.id, value: model } as acp.SetSessionConfigOptionRequest);
    } catch (err) {
      this.emit({ type: 'notice', level: 'warning', text: `Could not select model ${model}: ${(err as Error).message}` });
    }
  }

  send(input: TurnInput): Promise<TurnResult> {
    const run = async (): Promise<TurnResult> => {
      try {
        await this.ensureStarted();
      } catch (err) {
        return { status: 'failed', text: '', error: `Could not start ${this.manifest.displayName}: ${(err as Error).message}` };
      }
      this.turnCounter++;
      return new Promise<TurnResult>((resolve) => {
        this.turn = { resolve, texts: new Map(), order: [], cancelled: false, chunkIndex: 0 };
        this.emit({ type: 'turn_started' });
        let text = input.text;
        if (this.pendingInstructions) {
          text = `${this.pendingInstructions}\n\n---\n\n${text}`;
          this.pendingInstructions = undefined;
        }
        const blocks: acp.ContentBlock[] = [{ type: 'text', text }];
        const images = input.images ?? [];
        if (images.length && this.proc?.init.agentCapabilities?.promptCapabilities?.image) {
          for (const img of images) blocks.push({ type: 'image', mimeType: img.mimeType, data: readFileSync(img.path).toString('base64') });
        } else if (images.length) {
          this.emit({ type: 'notice', level: 'warning', text: `${this.manifest.displayName} does not accept images; only the text was sent.` });
        }
        const promptParams: acp.PromptRequest = { sessionId: this.sessionId!, prompt: blocks };
        this.proc!.connection.agent
          .request('session/prompt', promptParams)
          .then((res: acp.PromptResponse) => {
            if (!this.turn) return;
            if (res.stopReason === 'cancelled') this.finishTurn('cancelled');
            else {
              if (res.stopReason === 'refusal') this.emit({ type: 'notice', level: 'warning', text: `${this.manifest.displayName} refused the request.` });
              if (res.stopReason === 'max_tokens' || res.stopReason === 'max_turn_requests') {
                this.emit({ type: 'notice', level: 'warning', text: `${this.manifest.displayName} stopped early (${res.stopReason}).` });
              }
              this.finishTurn('completed');
            }
          })
          .catch((err: Error) => this.failTurn(`session/prompt failed: ${err.message}`));
      });
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  steer(): Promise<boolean> {
    return Promise.resolve(false);
  }

  async interrupt(): Promise<void> {
    const turn = this.turn;
    if (!turn || !this.proc || !this.sessionId) return;
    turn.cancelled = true;
    try {
      await this.proc.connection.agent.notify('session/cancel', { sessionId: this.sessionId });
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 5000));
    if (this.turn === turn && this.proc.child.pid) await killProcessTree(this.proc.child.pid);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.turn) this.finishTurn('cancelled');
    if (this.proc) await closeAcp(this.proc);
    this.listeners.clear();
  }

  private finalText(): string {
    if (!this.turn) return '';
    const last = this.turn.order[this.turn.order.length - 1];
    return last ? (this.turn.texts.get(last) ?? '') : '';
  }

  private finishTurn(status: TurnResult['status'], error?: string): void {
    const turn = this.turn;
    if (!turn) return;
    for (const itemId of turn.order) this.emit({ type: 'text_completed', itemId, text: turn.texts.get(itemId) ?? '' });
    const text = this.finalText();
    this.turn = undefined;
    const result: TurnResult = { status, text, error, usage: turn.usage, nativeSessionId: this.sessionId };
    this.emit({ type: 'turn_completed', result });
    turn.resolve(result);
  }

  private failTurn(message: string): void {
    if (!this.turn) return;
    this.emit({ type: 'notice', level: 'error', text: message });
    this.finishTurn('failed', message);
  }

  private onUpdate(notification: acp.SessionNotification): void {
    if (notification.sessionId !== this.sessionId) return;
    const u = notification.update;
    const turn = this.turn;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        if (!turn || u.content.type !== 'text') return;
        const itemId = u.messageId ?? `t${this.turnCounter}-m${turn.chunkIndex}`;
        if (!turn.texts.has(itemId)) turn.order.push(itemId);
        turn.texts.set(itemId, (turn.texts.get(itemId) ?? '') + u.content.text);
        this.emit({ type: 'text_delta', itemId, delta: u.content.text });
        return;
      }
      case 'agent_thought_chunk':
        if (u.content.type === 'text') this.emit({ type: 'reasoning_delta', itemId: `t${this.turnCounter}-thought`, delta: u.content.text });
        return;
      case 'tool_call': {
        if (turn) turn.chunkIndex++; // text after a tool call starts a new text item
        this.rememberToolCall(u.toolCallId, u.title, u.rawInput);
        this.emit({
          type: 'tool_started',
          itemId: u.toolCallId,
          toolName: u.name ?? u.kind ?? 'tool',
          title: truncateEnd(u.title || u.name || 'Tool call', 160),
          toolKind: acpToolKind(u.kind),
          input: summarizeInput(u.rawInput),
          files: (u.locations ?? []).map((l) => l.path),
        });
        if (u.status === 'completed' || u.status === 'failed') {
          this.emit({ type: 'tool_completed', itemId: u.toolCallId, status: u.status === 'failed' ? 'failed' : 'completed', output: toolContentText(u.content) });
        }
        return;
      }
      case 'tool_call_update': {
        this.rememberToolCall(u.toolCallId, u.title, u.rawInput);
        if (u.status === 'completed' || u.status === 'failed') {
          const output = toolContentText(u.content) || stringifyToolOutput(u.rawOutput);
          this.emit({ type: 'tool_completed', itemId: u.toolCallId, status: u.status === 'failed' ? 'failed' : 'completed', output, title: u.title ?? undefined });
        }
        return;
      }
      case 'plan':
        this.emit({
          type: 'plan',
          entries: u.entries.map((e) => ({ content: e.content, status: e.status === 'completed' ? 'completed' : e.status === 'in_progress' ? 'in_progress' : 'pending' })),
        });
        return;
      case 'usage_update': {
        const usage: RunUsage = { contextWindow: u.size, inputTokens: u.used };
        if (u.cost && typeof (u.cost as { amount?: number }).amount === 'number') usage.costUsd = (u.cost as { amount: number }).amount;
        if (turn) turn.usage = usage;
        this.emit({ type: 'usage', usage });
        return;
      }
      default:
        return;
    }
  }

  /** Titles and inputs of recent tool calls: some agents send permission requests without repeating them. */
  private readonly toolCalls = new Map<string, { title?: string; input?: unknown }>();

  private rememberToolCall(id: string, title: string | null | undefined, input: unknown): void {
    const prev = this.toolCalls.get(id) ?? {};
    this.toolCalls.set(id, { title: title?.trim() || prev.title, input: input ?? prev.input });
    if (this.toolCalls.size > 200) this.toolCalls.delete(this.toolCalls.keys().next().value!);
  }

  private async onPermission(request: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const tc = request.toolCall;
    const known = this.toolCalls.get(tc.toolCallId);
    const kind = acpToolKind(tc.kind);
    const input = (tc.rawInput ?? known?.input) as Record<string, unknown> | undefined;
    const command = commandFromInput(input);
    const title = tc.title?.trim() || known?.title || (command ? `Run: ${truncateEnd(command, 120)}` : '') || `${this.manifest.displayName} requests ${kind === 'other' ? 'permission' : `a ${kind} action`}`;
    let decision: PermissionDecision;
    try {
      decision = await this.options.permissionHandler({
        kind: kind === 'execute' ? 'command' : kind === 'edit' ? 'file_write' : kind === 'fetch' ? 'network' : kind === 'read' || kind === 'search' ? 'file_read' : 'other',
        toolName: tc.name ?? tc.kind ?? 'tool',
        title,
        details: summarizeInput(input, 2000) ?? toolContentText(tc.content) ?? '',
        command,
        paths: (tc.locations ?? []).map((l) => l.path),
        input,
        sessionScopeAvailable: request.options.some((o) => o.kind === 'allow_always'),
      });
    } catch {
      decision = { behavior: 'deny', scope: 'once' };
    }
    const wanted: acp.PermissionOptionKind[] =
      decision.behavior === 'allow'
        ? decision.scope === 'session'
          ? ['allow_always', 'allow_once']
          : ['allow_once', 'allow_always']
        : ['reject_once', 'reject_always'];
    for (const kindWanted of wanted) {
      const option = request.options.find((o) => o.kind === kindWanted);
      if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }
}
