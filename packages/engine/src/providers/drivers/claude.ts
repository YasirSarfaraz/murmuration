import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  maskAccount,
  type ModelInfo,
  type ProviderConfig,
  type RunUsage,
  type UsageSnapshot,
} from '@alien/shared';
import type { Logger } from '../../observability/logger.js';
import { buildChildEnv, killProcessTree, runCommand, spawnProcess } from '../../platform/process.js';
import { detectBinary } from '../detect.js';
import { readLines, tryParseJson } from '../lines.js';
import {
  claudeApprovalKind,
  claudeToolKind,
  claudeToolTitle,
  stringifyToolOutput,
  summarizeInput,
  toolFiles,
} from '../toolinfo.js';
import type {
  AgentEvent,
  AgentEventListener,
  AgentSession,
  AuthResult,
  CreateSessionOptions,
  DetectResult,
  PermissionHandler,
  ProviderDriver,
  ProviderManifest,
  TurnInput,
  TurnResult,
} from '../types.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Claude Code driver: runs the user's own, unmodified `claude` binary in headless stream-json mode.
 * Verified against Claude Code 2.1.339: multi-turn over stdin, `--permission-prompt-tool stdio` →
 * `control_request{can_use_tool}`, host `initialize` → models, `rate_limit_event` → quota.
 */
export class ClaudeDriver implements ProviderDriver {
  readonly kind = 'claude-stream' as const;

  detect(manifest: ProviderManifest, config: ProviderConfig): Promise<DetectResult> {
    return detectBinary(manifest, config);
  }

  async authStatus(_manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<AuthResult> {
    if (config.apiKeyMode) {
      return { state: 'unknown', method: 'api-key', detail: 'API-key mode: the key from Windows Credential Manager is passed to Claude Code.' };
    }
    const res = await runCommand(binary, ['auth', 'status'], { timeoutMs: 20_000, env: await buildChildEnv(this.baseEnv(config)) });
    const parsed = tryParseJson(res.stdout.trim());
    if (!isObj(parsed)) {
      return { state: 'error', detail: (res.stderr || res.stdout || 'No output from `claude auth status`').slice(0, 300) };
    }
    const loggedIn = parsed.loggedIn === true;
    return {
      state: loggedIn ? 'authenticated' : 'unauthenticated',
      method: typeof parsed.authMethod === 'string' ? parsed.authMethod : undefined,
      plan: typeof parsed.subscriptionType === 'string' ? parsed.subscriptionType : undefined,
      account: maskAccount(typeof parsed.email === 'string' ? parsed.email : undefined),
      expiresAt: typeof parsed.loginExpiresAt === 'string' ? parsed.loginExpiresAt : undefined,
      detail: loggedIn ? undefined : 'Not signed in. Use “Sign in” to run `claude auth login`.',
    };
  }

  /** Model discovery through the host `initialize` control request (no prompt is sent, no tokens used). */
  async listModels(_manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<ModelInfo[]> {
    const info = await this.hostInitialize(binary, config, 45_000);
    const models = Array.isArray(info?.models) ? info.models : [];
    return models
      .map((m): ModelInfo | undefined => {
        if (typeof m === 'string') return { id: m, label: m };
        if (isObj(m) && typeof m.value === 'string') {
          return {
            id: m.value,
            label: typeof m.displayName === 'string' ? m.displayName : m.value,
            description: typeof m.description === 'string' ? m.description : undefined,
            isDefault: m.value === 'default',
          };
        }
        return undefined;
      })
      .filter((m): m is ModelInfo => Boolean(m));
  }

  async test(_manifest: ProviderManifest, binary: string, config: ProviderConfig): Promise<{ ok: boolean; message: string }> {
    const info = await this.hostInitialize(binary, config, 45_000);
    if (!info) return { ok: false, message: 'Claude Code did not answer the initialize handshake.' };
    const version = typeof info.claude_code_version === 'string' ? info.claude_code_version : 'unknown';
    const count = Array.isArray(info.models) ? info.models.length : 0;
    return { ok: true, message: `Claude Code ${version} responded; ${count} models available. No prompt was sent.` };
  }

  createSession(manifest: ProviderManifest, options: CreateSessionOptions): Promise<AgentSession> {
    return Promise.resolve(new ClaudeSession(manifest.id, options));
  }

  private baseEnv(config: ProviderConfig): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...config.env };
    // Without API-key mode the subscription sign-in must be used, so an inherited key is not passed through.
    if (!config.apiKeyMode) env.ANTHROPIC_API_KEY = undefined;
    return env;
  }

  /** The host initialize response with optional plugin folders loaded (no prompt is sent). Used to verify skill packs. */
  async initializeWithPlugins(binary: string, config: ProviderConfig, pluginDirs: string[]): Promise<Json | undefined> {
    return this.hostInitialize(binary, config, 60_000, pluginDirs.flatMap((d) => ['--plugin-dir', d]));
  }

  private async hostInitialize(binary: string, config: ProviderConfig, timeoutMs: number, extraArgs: string[] = []): Promise<Json | undefined> {
    const env = await buildChildEnv({ ...this.baseEnv(config), CLAUDE_CODE_SIMPLE: undefined });
    const child = spawnProcess(
      binary,
      ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--no-session-persistence', ...extraArgs],
      { env, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: Json | undefined) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdin?.end();
        setTimeout(() => {
          if (child.exitCode === null && child.pid) void killProcessTree(child.pid);
        }, 3000).unref();
        resolve(value);
      };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      readLines(child.stdout!, (line) => {
        const msg = tryParseJson(line);
        if (isObj(msg) && msg.type === 'control_response' && isObj(msg.response)) {
          const inner = msg.response;
          finish(inner.subtype === 'success' && isObj(inner.response) ? inner.response : undefined);
        }
      });
      child.on('error', () => finish(undefined));
      child.on('exit', () => finish(undefined));
      child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } })}\n`);
    });
  }
}

interface PendingControl {
  resolve: (value: Json) => void;
  reject: (err: Error) => void;
}

interface ActiveTurn {
  resolve: (result: TurnResult) => void;
  texts: Map<string, string>;
  finalText: string;
  cancelled: boolean;
}

export class ClaudeSession implements AgentSession {
  readonly providerId: string;
  private child?: ChildProcess;
  private readonly listeners = new Set<AgentEventListener>();
  private readonly pendingControl = new Map<string, PendingControl>();
  private controlSeq = 0;
  private turn?: ActiveTurn;
  private queue: Promise<unknown> = Promise.resolve();
  private sessionId: string | undefined;
  private resumeMode: boolean;
  private model?: string;
  private disposed = false;
  private stderrTail = '';
  private readonly scratchDir: string;
  private currentMessageId = '';
  /** Stream item ids per message and block type, in arrival order (Claude sends one assistant event per block). */
  private readonly streamBlocks = new Map<string, { text: string[]; thinking: string[] }>();
  private readonly consumedBlocks = new Set<string>();
  private fallbackBlock = 0;
  private readonly log: Logger;
  private readonly permissionHandler: PermissionHandler;
  private sawInit = false;

  constructor(
    providerId: string,
    private readonly options: CreateSessionOptions,
  ) {
    this.providerId = providerId;
    this.log = options.logger;
    this.permissionHandler = options.permissionHandler;
    this.resumeMode = Boolean(options.resumeId);
    this.sessionId = options.resumeId ?? randomUUID();
    this.scratchDir = join(options.runDir, `claude-${randomUUID().slice(0, 8)}`);
  }

  get nativeSessionId(): string | undefined {
    return this.sessionId;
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

  private buildArgs(): string[] {
    const o = this.options;
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
    ];
    if (this.resumeMode && this.sessionId) args.push('--resume', this.sessionId);
    else if (this.sessionId) args.push('--session-id', this.sessionId);
    if (o.model && o.model !== 'default') args.push('--model', o.model);
    if (o.effort) args.push('--effort', o.effort);

    mkdirSync(this.scratchDir, { recursive: true });
    if (o.mcp) {
      const file = join(this.scratchDir, 'mcp.json');
      const config = {
        mcpServers: {
          [o.mcp.name]: { type: 'http', url: o.mcp.url, headers: { Authorization: `Bearer ${o.mcp.token}` } },
        },
      };
      writeFileSync(file, JSON.stringify(config), { encoding: 'utf8', mode: 0o600 });
      args.push('--mcp-config', file);
      // Collaboration tools are pre-approved: their own policy is enforced by the engine.
      args.push('--allowedTools', `mcp__${o.mcp.name}`);
    }
    if (!o.config.useUserMcpServers) args.push('--strict-mcp-config');
    // Skill packs are loaded for this session only; the user's own Claude configuration is not touched.
    for (const dir of o.pluginDirs ?? []) args.push('--plugin-dir', dir);
    if (o.instructions) {
      const file = join(this.scratchDir, 'instructions.md');
      writeFileSync(file, o.instructions, { encoding: 'utf8', mode: 0o600 });
      args.push('--append-system-prompt-file', file);
    }
    const p = o.permissions;
    const disallowed: string[] = [];
    if (p.fileWrite === 'none') disallowed.push('Edit', 'MultiEdit', 'Write', 'NotebookEdit');
    if (p.shell === 'deny') disallowed.push('Bash', 'PowerShell');
    if (p.network === 'deny') disallowed.push('WebFetch', 'WebSearch');
    // A single comma-separated value: the option is variadic and must not swallow later arguments.
    if (disallowed.length) args.push('--disallowedTools', disallowed.join(','));
    args.push('--permission-mode', 'default');
    for (const dir of o.additionalDirectories) args.push('--add-dir', dir);
    args.push(...o.config.extraArgs);
    return args;
  }

  private async ensureProcess(): Promise<void> {
    if (this.alive) return;
    if (this.disposed) throw new Error('Session disposed');
    const o = this.options;
    const env = await buildChildEnv({
      ...o.config.env,
      ANTHROPIC_API_KEY: o.config.apiKeyMode ? o.apiKey : undefined,
      MCP_TOOL_TIMEOUT: o.mcp ? String(o.mcp.toolTimeoutSec * 1000) : undefined,
    });
    const args = this.buildArgs();
    this.log.info('starting claude', { cwd: o.cwd, resume: this.resumeMode, args: args.filter((a) => !a.includes('Bearer')) });
    const child = spawnProcess(o.binary, args, { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.sawInit = false;
    readLines(child.stdout!, (line) => this.onLine(line));
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-4000);
      o.transcript?.('err', d);
    });
    child.on('error', (err) => {
      this.log.error('claude process error', { err });
      this.failTurn(`Failed to start Claude Code: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      this.log.info('claude exited', { code, signal });
      this.emit({ type: 'exit', code, signal });
      for (const [, p] of this.pendingControl) p.reject(new Error('Claude Code exited'));
      this.pendingControl.clear();
      if (this.turn) {
        const reason = this.turn.cancelled ? undefined : this.describeExit(code);
        if (this.turn.cancelled) this.finishTurn({ status: 'cancelled', text: this.turn.finalText });
        else this.failTurn(reason ?? 'Claude Code exited unexpectedly');
      }
      // A resumed conversation that no longer exists: fall back to a fresh session next time.
      if (this.resumeMode && !this.sawInit && /no conversation found|not found/i.test(this.stderrTail)) {
        this.emit({ type: 'notice', level: 'warning', text: 'The previous Claude conversation could not be resumed; a new one will be started.' });
        this.resumeMode = false;
        this.sessionId = randomUUID();
      }
    });
  }

  private describeExit(code: number | null): string {
    const tail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(' ');
    return `Claude Code exited (code ${code ?? 'null'})${tail ? `: ${tail}` : ''}`;
  }

  private write(obj: unknown): void {
    const line = JSON.stringify(obj);
    this.options.transcript?.('in', line);
    this.child?.stdin?.write(`${line}\n`);
  }

  private controlRequest(request: Json, timeoutMs = 15_000): Promise<Json> {
    const requestId = `alien_${++this.controlSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControl.delete(requestId);
        reject(new Error(`control request ${String(request.subtype)} timed out`));
      }, timeoutMs);
      this.pendingControl.set(requestId, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.write({ type: 'control_request', request_id: requestId, request });
    });
  }

  send(input: TurnInput): Promise<TurnResult> {
    const run = async (): Promise<TurnResult> => {
      await this.ensureProcess();
      return new Promise<TurnResult>((resolve) => {
        this.turn = { resolve, texts: new Map(), finalText: '', cancelled: false };
        this.emit({ type: 'turn_started' });
        const content = input.images?.length
          ? [
              { type: 'text', text: input.text },
              ...input.images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: readFileSync(img.path).toString('base64') } })),
            ]
          : input.text;
        this.write({ type: 'user', message: { role: 'user', content } });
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
    if (!this.turn || !this.child) return;
    this.turn.cancelled = true;
    try {
      await this.controlRequest({ subtype: 'interrupt' }, 5000);
    } catch {
      /* fall through to the hard stop below */
    }
    // Give the CLI a moment to emit its result; then stop the process tree.
    await new Promise((r) => setTimeout(r, 4000));
    if (this.turn && this.child?.pid) {
      this.log.warn('interrupt did not finish the turn; killing claude process tree');
      await killProcessTree(this.child.pid);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.turn) this.finishTurn({ status: 'cancelled', text: this.turn.finalText });
    const child = this.child;
    if (child && child.exitCode === null) {
      child.stdin?.end();
      await new Promise((r) => setTimeout(r, 300));
      if (child.exitCode === null && child.pid) await killProcessTree(child.pid);
    }
    try {
      rmSync(this.scratchDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    this.listeners.clear();
  }

  private finishTurn(result: TurnResult): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    const final = { ...result, nativeSessionId: this.sessionId };
    this.emit({ type: 'turn_completed', result: final });
    turn.resolve(final);
  }

  private failTurn(message: string): void {
    if (!this.turn) return;
    this.emit({ type: 'notice', level: 'error', text: message });
    this.finishTurn({ status: 'failed', text: this.turn.finalText, error: message });
  }

  private onLine(line: string): void {
    this.options.transcript?.('out', line);
    const msg = tryParseJson(line);
    if (!isObj(msg)) return;
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          this.sawInit = true;
          if (typeof msg.session_id === 'string') {
            this.sessionId = msg.session_id;
            this.resumeMode = true; // later restarts of this process continue the same conversation
          }
          if (typeof msg.model === 'string') this.model = msg.model;
          if (this.sessionId) this.emit({ type: 'session', nativeSessionId: this.sessionId, model: this.model });
        }
        return;
      case 'stream_event':
        if (msg.parent_tool_use_id) return; // subagent internals are not part of the top-level transcript
        this.onStreamEvent(msg.event);
        return;
      case 'assistant':
        if (msg.parent_tool_use_id) return;
        this.onAssistant(msg.message);
        return;
      case 'user':
        if (msg.parent_tool_use_id) return;
        this.onUserEcho(msg.message);
        return;
      case 'result':
        this.onResult(msg);
        return;
      case 'rate_limit_event':
        this.onRateLimit(msg.rate_limit_info);
        return;
      case 'control_request':
        void this.onControlRequest(msg);
        return;
      case 'control_response': {
        const response = isObj(msg.response) ? msg.response : undefined;
        const id = response && typeof response.request_id === 'string' ? response.request_id : undefined;
        if (!id) return;
        const pending = this.pendingControl.get(id);
        if (!pending) return;
        this.pendingControl.delete(id);
        if (response!.subtype === 'success') pending.resolve(isObj(response!.response) ? response!.response : {});
        else pending.reject(new Error(String(response!.error ?? 'control request failed')));
        return;
      }
      default:
        return;
    }
  }

  private blocksFor(msgId: string): { text: string[]; thinking: string[] } {
    let b = this.streamBlocks.get(msgId);
    if (!b) {
      b = { text: [], thinking: [] };
      this.streamBlocks.set(msgId, b);
      if (this.streamBlocks.size > 200) this.streamBlocks.delete(this.streamBlocks.keys().next().value!);
    }
    return b;
  }

  /** Item id for a completed block: the oldest unconsumed stream block of that type in the same message. */
  private claimBlock(msgId: string, kind: 'text' | 'thinking'): string {
    const queue = this.blocksFor(msgId)[kind];
    const id = queue.find((x) => !this.consumedBlocks.has(x)) ?? `${msgId}:a${++this.fallbackBlock}`;
    this.consumedBlocks.add(id);
    return id;
  }

  private onStreamEvent(event: unknown): void {
    if (!isObj(event)) return;
    if (event.type === 'message_start' && isObj(event.message) && typeof event.message.id === 'string') {
      this.currentMessageId = event.message.id;
      return;
    }
    if (event.type === 'content_block_start' && typeof event.index === 'number' && isObj(event.content_block)) {
      const itemId = `${this.currentMessageId}:${event.index}`;
      const type = event.content_block.type;
      if (type === 'text') this.blocksFor(this.currentMessageId).text.push(itemId);
      else if (type === 'thinking') this.blocksFor(this.currentMessageId).thinking.push(itemId);
      return;
    }
    if (event.type === 'content_block_delta' && isObj(event.delta) && typeof event.index === 'number') {
      const itemId = `${this.currentMessageId}:${event.index}`;
      if (event.delta.type === 'text_delta' && typeof event.delta.text === 'string' && event.delta.text.length > 0) {
        const blocks = this.blocksFor(this.currentMessageId);
        if (!blocks.text.includes(itemId)) blocks.text.push(itemId);
        this.emit({ type: 'text_delta', itemId, delta: event.delta.text });
        if (this.turn) this.turn.texts.set(itemId, (this.turn.texts.get(itemId) ?? '') + event.delta.text);
      } else if (event.delta.type === 'thinking_delta' && typeof event.delta.thinking === 'string' && event.delta.thinking.length > 0) {
        this.emit({ type: 'reasoning_delta', itemId, delta: event.delta.thinking });
      }
    }
  }

  private onAssistant(message: unknown): void {
    if (!isObj(message) || !Array.isArray(message.content)) return;
    const msgId = typeof message.id === 'string' ? message.id : this.currentMessageId;
    message.content.forEach((block) => {
      if (!isObj(block)) return;
      if (block.type === 'text' && typeof block.text === 'string') {
        const itemId = this.claimBlock(msgId, 'text');
        if (!block.text) return;
        this.emit({ type: 'text_completed', itemId, text: block.text });
        if (this.turn) {
          this.turn.texts.set(itemId, block.text);
          this.turn.finalText = block.text;
        }
      } else if (block.type === 'thinking') {
        const itemId = this.claimBlock(msgId, 'thinking');
        if (typeof block.thinking === 'string' && block.thinking.length > 0) this.emit({ type: 'reasoning_completed', itemId, text: block.thinking });
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        this.emit({
          type: 'tool_started',
          itemId: block.id,
          toolName: block.name,
          title: claudeToolTitle(block.name, block.input),
          toolKind: claudeToolKind(block.name),
          input: summarizeInput(block.input),
          files: toolFiles(block.input),
        });
      }
    });
  }

  private onUserEcho(message: unknown): void {
    if (!isObj(message) || !Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (isObj(block) && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const output = stringifyToolOutput(block.content);
        const denied = /denied|not allowed|permission/i.test(output) && block.is_error === true;
        this.emit({
          type: 'tool_completed',
          itemId: block.tool_use_id,
          status: denied ? 'denied' : block.is_error ? 'failed' : 'completed',
          output,
        });
      }
    }
  }

  private onResult(msg: Json): void {
    const usage: RunUsage = {};
    if (isObj(msg.usage)) {
      usage.inputTokens = num(msg.usage.input_tokens) + num(msg.usage.cache_read_input_tokens) + num(msg.usage.cache_creation_input_tokens);
      usage.cachedInputTokens = num(msg.usage.cache_read_input_tokens);
      usage.outputTokens = num(msg.usage.output_tokens);
    }
    if (typeof msg.total_cost_usd === 'number') usage.costUsd = msg.total_cost_usd;
    if (isObj(msg.modelUsage)) {
      const [model, mu] = Object.entries(msg.modelUsage)[0] ?? [];
      if (model) usage.model = model;
      if (isObj(mu) && typeof mu.contextWindow === 'number') usage.contextWindow = mu.contextWindow;
    }
    this.emit({ type: 'usage', usage });
    const text = typeof msg.result === 'string' ? msg.result : this.turn?.finalText ?? '';
    const cancelled = this.turn?.cancelled ?? false;
    if (msg.is_error === true || (typeof msg.subtype === 'string' && msg.subtype !== 'success')) {
      if (cancelled) this.finishTurn({ status: 'cancelled', text, usage });
      else {
        const error = typeof msg.result === 'string' && msg.result ? msg.result : `Claude Code reported ${String(msg.subtype ?? 'an error')}`;
        this.finishTurn({ status: 'failed', text, error, usage });
      }
      return;
    }
    this.finishTurn({ status: cancelled ? 'cancelled' : 'completed', text, usage });
  }

  private onRateLimit(info: unknown): void {
    if (!isObj(info)) return;
    const windows: UsageSnapshot['windows'] = [];
    const unified = isObj(info.unifiedWindows) ? info.unifiedWindows : {};
    const label: Record<string, string> = { five_hour: '5-hour window', seven_day: 'Weekly window' };
    for (const [key, w] of Object.entries(unified)) {
      if (!isObj(w) || typeof w.utilization !== 'number') continue;
      windows.push({
        label: label[key] ?? key,
        usedPercent: Math.round(w.utilization * 1000) / 10,
        resetsAt: typeof w.resetsAt === 'number' ? new Date(w.resetsAt * 1000).toISOString() : undefined,
      });
    }
    if (!windows.length && typeof info.status === 'string') {
      windows.push({ label: String(info.rateLimitType ?? 'limit'), usedPercent: info.status === 'allowed' ? 0 : 100 });
    }
    this.emit({
      type: 'rate_limit',
      snapshot: {
        providerId: this.providerId,
        source: 'Claude Code rate_limit_event',
        windows,
        updatedAt: new Date().toISOString(),
        note: info.status !== 'allowed' ? `Status: ${String(info.status)}` : undefined,
      },
    });
  }

  private async onControlRequest(msg: Json): Promise<void> {
    const requestId = typeof msg.request_id === 'string' ? msg.request_id : undefined;
    const request = isObj(msg.request) ? msg.request : undefined;
    if (!requestId || !request) return;
    if (request.subtype !== 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: `Unsupported request: ${String(request.subtype)}` } });
      return;
    }
    const toolName = typeof request.tool_name === 'string' ? request.tool_name : 'unknown';
    const input = isObj(request.input) ? request.input : {};
    const command = typeof input.command === 'string' ? input.command : undefined;
    let response: Json;
    try {
      const decision = await this.permissionHandler({
        kind: claudeApprovalKind(toolName),
        toolName,
        title: claudeToolTitle(toolName, input),
        details: typeof request.description === 'string' ? request.description : summarizeInput(input, 2000) ?? toolName,
        command,
        paths: toolFiles(input),
        input,
        sessionScopeAvailable: true,
      });
      response =
        decision.behavior === 'allow'
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: decision.message ?? 'Denied by Murmuration permission policy.' };
    } catch (err) {
      response = { behavior: 'deny', message: `Permission check failed: ${(err as Error).message}` };
    }
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
