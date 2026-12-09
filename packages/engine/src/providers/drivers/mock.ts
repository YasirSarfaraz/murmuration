import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { firstLine, truncateEnd, type ModelInfo, type ProviderConfig, type UsageSnapshot } from '@alien/shared';
import type { Logger } from '../../observability/logger.js';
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

/**
 * Deterministic mock provider.
 *
 * A prompt may contain a fenced block of mock directives:
 *
 * ```mock
 * {"steps": [{"say": "Looking at the repository"}, {"tool": "ask_agent", "args": {"agent": "codex", "question": "…"}}, {"say": "Codex said: {{last}}"}]}
 * ```
 *
 * Steps: say · think · tool (calls the engine MCP server over HTTP, like a real CLI) · permission · write · sleep ·
 * plan · fail. Without directives the agent answers with a deterministic summary of the request. The mock never
 * pretends to be an AI model: every answer is visibly labelled.
 */
export interface MockStep {
  say?: string;
  think?: string;
  tool?: string;
  args?: Record<string, unknown>;
  permission?: { kind?: string; title?: string; command?: string; paths?: string[] };
  write?: { path: string; content: string };
  sleep?: number;
  plan?: string[];
  fail?: string;
}

/**
 * Returns the steps of the first mock block whose body is valid directive JSON (each fence tried independently).
 * A fence "```mock:<handle>" applies only to the participant with that handle and takes precedence over a plain
 * "```mock" fence, so one message can script every role of a multi-agent workflow.
 */
export function parseMockScript(prompt: string, handle?: string): MockStep[] | undefined {
  if (handle) {
    const own = parseMockFence(prompt, `mock:${handle}`);
    if (own) return own;
  }
  return parseMockFence(prompt, 'mock');
}

function parseMockFence(prompt: string, tag: string): MockStep[] | undefined {
  const fence = '```' + tag;
  let sawBlock = false;
  let from = 0;
  for (;;) {
    const start = prompt.indexOf(fence, from);
    if (start < 0) break;
    from = start + fence.length;
    const bodyStart = prompt.indexOf('\n', start);
    if (bodyStart < 0) break;
    // Only a fence that starts a line and has nothing else on it counts (quoted excerpts are ignored).
    const atLineStart = start === 0 || prompt[start - 1] === '\n';
    if (!atLineStart || prompt.slice(start + fence.length, bodyStart).trim() !== '') continue;
    sawBlock = true;
    const end = prompt.indexOf('\n```', bodyStart);
    if (end < 0) break;
    try {
      const parsed = JSON.parse(prompt.slice(bodyStart + 1, end).replace(/\r$/, '')) as { steps?: MockStep[] } | MockStep[];
      const steps = Array.isArray(parsed) ? parsed : parsed.steps;
      if (Array.isArray(steps)) return steps;
    } catch {
      /* try the next block */
    }
  }
  return sawBlock ? [{ fail: 'Invalid mock directive JSON' }] : undefined;
}

export class MockDriver implements ProviderDriver {
  readonly kind = 'mock' as const;

  detect(): Promise<DetectResult> {
    return Promise.resolve({ installed: true, path: 'builtin:mock', version: '1.0.0' });
  }
  authStatus(): Promise<AuthResult> {
    return Promise.resolve({ state: 'authenticated', method: 'built-in', plan: 'offline' });
  }
  listModels(manifest: ProviderManifest): Promise<ModelInfo[]> {
    return Promise.resolve(manifest.staticModels ?? []);
  }
  usage(manifest: ProviderManifest): Promise<UsageSnapshot | undefined> {
    return Promise.resolve({
      providerId: manifest.id,
      source: 'mock (simulated)',
      windows: [{ label: 'Simulated window', usedPercent: 0 }],
      updatedAt: new Date().toISOString(),
      note: 'Simulated values from the mock provider.',
    });
  }
  test(): Promise<{ ok: boolean; message: string }> {
    return Promise.resolve({ ok: true, message: 'Mock provider is built in and always available.' });
  }
  createSession(manifest: ProviderManifest, options: CreateSessionOptions): Promise<AgentSession> {
    return Promise.resolve(new MockSession(manifest.id, options));
  }
}

export class MockSession implements AgentSession {
  readonly providerId: string;
  private readonly listeners = new Set<AgentEventListener>();
  private sessionId: string;
  private running = false;
  private cancelRequested = false;
  private disposed = false;
  private mcpClient?: Client;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly log: Logger;
  private turnNo = 0;
  private readonly steeredTexts: string[] = [];
  private readonly delayMs: number;

  constructor(
    providerId: string,
    private readonly options: CreateSessionOptions,
  ) {
    this.providerId = providerId;
    this.sessionId = options.resumeId ?? `mock-${randomUUID()}`;
    this.log = options.logger;
    this.delayMs = options.model === 'mock-fast' || options.config.env.ALIEN_MOCK_FAST === '1' ? 0 : 15;
  }

  get nativeSessionId(): string {
    return this.sessionId;
  }
  get busy(): boolean {
    return this.running;
  }
  get alive(): boolean {
    return !this.disposed;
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

  send(input: TurnInput): Promise<TurnResult> {
    const run = () => this.runTurn(input);
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  steer(text: string): Promise<boolean> {
    if (!this.running) return Promise.resolve(false);
    this.steeredTexts.push(text);
    return Promise.resolve(true);
  }

  interrupt(): Promise<void> {
    if (this.running) this.cancelRequested = true;
    return Promise.resolve();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.cancelRequested = true;
    try {
      await this.mcpClient?.close();
    } catch {
      /* ignore */
    }
    this.listeners.clear();
  }

  private async sleep(ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.cancelRequested) return;
      await new Promise((r) => setTimeout(r, Math.min(25, end - Date.now())));
    }
  }

  private async streamText(itemId: string, text: string): Promise<void> {
    const chunks = text.match(/[\s\S]{1,24}/g) ?? [text];
    for (const chunk of chunks) {
      if (this.cancelRequested) return;
      this.emit({ type: 'text_delta', itemId, delta: chunk });
      if (this.delayMs) await this.sleep(this.delayMs);
    }
    this.emit({ type: 'text_completed', itemId, text });
  }

  private async mcp(): Promise<Client> {
    if (this.mcpClient) return this.mcpClient;
    const m = this.options.mcp;
    if (!m) throw new Error('No collaboration tools are attached to this mock agent (single-agent mode?)');
    const client = new Client({ name: 'murmuration-mock-agent', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(m.url), {
      requestInit: { headers: { Authorization: `Bearer ${m.token}` } },
    });
    await client.connect(transport);
    this.mcpClient = client;
    return client;
  }

  private async runTurn(input: TurnInput): Promise<TurnResult> {
    this.running = true;
    this.cancelRequested = false;
    this.turnNo++;
    this.emit({ type: 'session', nativeSessionId: this.sessionId, model: this.options.model ?? 'mock-standard' });
    this.emit({ type: 'turn_started' });
    const imageNote = input.images?.length ? `received ${input.images.length} image(s): ${input.images.map((i) => i.mimeType).join(',')}` : 'no images';
    const vars: Record<string, string> = { last: '', prompt: input.text, images: imageNote };
    let finalText = '';
    let textItems = 0;
    const steps = parseMockScript(input.text, this.options.agentHandle) ?? this.defaultSteps(input.text, input.images?.length ? imageNote : undefined);
    try {
      for (const step of steps) {
        if (this.cancelRequested) break;
        if (step.say !== undefined) {
          const text = this.render(step.say, vars);
          finalText = text;
          await this.streamText(`mock-${this.turnNo}-t${textItems++}`, text);
        } else if (step.think !== undefined) {
          const text = this.render(step.think, vars);
          const itemId = `mock-${this.turnNo}-r${textItems++}`;
          this.emit({ type: 'reasoning_delta', itemId, delta: text });
          this.emit({ type: 'reasoning_completed', itemId, text });
        } else if (step.tool) {
          vars.last = await this.callTool(step.tool, this.renderDeep(step.args ?? {}, vars) as Record<string, unknown>);
          vars.task_id = /task_[0-9a-f]{28}/.exec(vars.last)?.[0] ?? vars.task_id ?? '';
        } else if (step.permission) {
          const decision = await this.options.permissionHandler({
            kind: (step.permission.kind as 'command') ?? 'command',
            toolName: 'mock',
            title: step.permission.title ?? `Run: ${step.permission.command ?? 'command'}`,
            details: step.permission.command ?? '',
            command: step.permission.command,
            paths: step.permission.paths ?? [],
            sessionScopeAvailable: true,
          });
          vars.last = decision.behavior === 'allow' ? 'allowed' : 'denied';
        } else if (step.write) {
          vars.last = await this.writeFile(step.write.path, this.render(step.write.content, vars));
        } else if (step.sleep) {
          await this.sleep(step.sleep);
        } else if (step.plan) {
          this.emit({ type: 'plan', entries: step.plan.map((content, i) => ({ content, status: i === 0 ? 'in_progress' : 'pending' })) });
        } else if (step.fail) {
          throw new Error(this.render(step.fail, vars));
        }
      }
      if (this.steeredTexts.length) {
        const steered = this.steeredTexts.splice(0);
        const text = `[mock:${this.providerId}] Also noted while working: ${steered.map((s) => firstLine(s, 80)).join(' | ')}`;
        finalText = text;
        await this.streamText(`mock-${this.turnNo}-steer`, text);
      }
      const usage = { inputTokens: Math.ceil(input.text.length / 4), outputTokens: Math.ceil(finalText.length / 4), contextWindow: 200_000, model: this.options.model ?? 'mock-standard' };
      this.emit({ type: 'usage', usage });
      const result: TurnResult = this.cancelRequested
        ? { status: 'cancelled', text: finalText, nativeSessionId: this.sessionId, usage }
        : { status: 'completed', text: finalText, nativeSessionId: this.sessionId, usage };
      this.emit({ type: 'turn_completed', result });
      return result;
    } catch (err) {
      const message = (err as Error).message;
      this.emit({ type: 'notice', level: 'error', text: `Mock agent failed: ${message}` });
      const result: TurnResult = { status: 'failed', text: finalText, error: message, nativeSessionId: this.sessionId };
      this.emit({ type: 'turn_completed', result });
      return result;
    } finally {
      this.running = false;
    }
  }

  /** Accounts: the mock reports which isolated account home it ran with (the real CLIs use theirs for sign-in). */
  private accountTag(): string {
    const home = this.options.config.env.ALIEN_MOCK_ACCOUNT_HOME;
    return home ? ` account-home=${basename(home)}` : '';
  }

  private defaultSteps(prompt: string, imageNote?: string): MockStep[] {
    // Hand-offs from other agents carry the request between REQUEST markers (see context/handoff.ts).
    const request = /<request>\s*([\s\S]*?)\s*<\/request>/i.exec(prompt)?.[1] ?? prompt;
    const subject = firstLine(request.replace(/```[\s\S]*?```/g, ''), 100) || 'the request';
    return [
      { think: `Considering: ${subject}` },
      {
        say:
          `[mock:${this.providerId}${this.accountTag()}]${imageNote ? ` (${imageNote})` : ''} I reviewed “${subject}”. This is a deterministic mock response (no AI model was used).\n\n` +
          `<SUMMARY>Mock analysis of “${subject}” completed.</SUMMARY>`,
      },
    ];
  }

  private render(template: string, vars: Record<string, string>): string {
    // Nested scripts meant for another agent are forwarded verbatim; that agent renders its own variables.
    if (template.includes('```mock')) return template;
    return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
  }

  private renderDeep(value: unknown, vars: Record<string, string>): unknown {
    if (typeof value === 'string') return this.render(value, vars);
    if (Array.isArray(value)) return value.map((v) => this.renderDeep(v, vars));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.renderDeep(v, vars)]));
    }
    return value;
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const itemId = `mock-${this.turnNo}-tool-${randomUUID().slice(0, 6)}`;
    const mcpName = this.options.mcp?.name ?? 'murmur';
    this.emit({
      type: 'tool_started',
      itemId,
      toolName: `mcp__${mcpName}__${name}`,
      title: truncateEnd(`${name.replace(/_/g, ' ')}${typeof args.agent === 'string' ? ` → ${args.agent}` : ''}`, 160),
      toolKind: 'mcp',
      input: truncateEnd(JSON.stringify(args), 600),
    });
    try {
      const client = await this.mcp();
      const res = await client.callTool({ name, arguments: args });
      const content = Array.isArray(res.content) ? res.content : [];
      const text = content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('\n');
      const failed = res.isError === true;
      this.emit({ type: 'tool_completed', itemId, status: failed ? 'failed' : 'completed', output: truncateEnd(text, 4000) });
      return text;
    } catch (err) {
      const message = (err as Error).message;
      this.emit({ type: 'tool_completed', itemId, status: 'failed', output: message });
      return `ERROR: ${message}`;
    }
  }

  private async writeFile(relPath: string, content: string): Promise<string> {
    const target = isAbsolute(relPath) ? relPath : resolve(this.options.cwd, relPath);
    const itemId = `mock-${this.turnNo}-write-${randomUUID().slice(0, 6)}`;
    this.emit({ type: 'tool_started', itemId, toolName: 'Write', title: `Write ${relPath}`, toolKind: 'edit', files: [target] });
    const decision = await this.options.permissionHandler({
      kind: 'file_write',
      toolName: 'Write',
      title: `Write ${relPath}`,
      details: truncateEnd(content, 500),
      paths: [target],
      sessionScopeAvailable: true,
    });
    if (decision.behavior !== 'allow') {
      this.emit({ type: 'tool_completed', itemId, status: 'denied', output: decision.message ?? 'denied' });
      return 'denied';
    }
    const rel = relative(this.options.cwd, target);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
    this.emit({ type: 'tool_completed', itemId, status: 'completed', output: `Wrote ${rel}` });
    return 'written';
  }
}
