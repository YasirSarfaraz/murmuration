import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSIONS, type ProviderConfig } from '@alien/shared';
import { nullLogger } from '../src/observability/logger.js';
import { AcpDriver, parseCliModels, parseCliUsage } from '../src/providers/drivers/acp.js';
import { ClaudeDriver } from '../src/providers/drivers/claude.js';
import { CodexDriver } from '../src/providers/drivers/codex.js';
import { BUILTIN_MANIFESTS, customAcpManifest } from '../src/providers/manifests.js';
import type { AgentEvent, AgentSession, CreateSessionOptions, PermissionDecision, ProviderManifest } from '../src/providers/types.js';
import { cleanup, FIXTURES, tempDir } from './helpers.js';

const isWin = process.platform === 'win32';
const work = tempDir('drivers');
afterAll(() => cleanup(work));

const config = (binaryPath: string, extra: Partial<ProviderConfig> = {}): ProviderConfig => ({
  enabled: true,
  binaryPath,
  extraArgs: [],
  env: {},
  useUserMcpServers: false,
  apiKeyMode: false,
  ...extra,
});
const manifest = (id: string): ProviderManifest => BUILTIN_MANIFESTS.find((m) => m.id === id)!;

function sessionOptions(binary: string, decide: PermissionDecision['behavior'] = 'allow', extra: Partial<CreateSessionOptions> = {}): CreateSessionOptions {
  return {
    binary,
    config: config(binary),
    cwd: work,
    permissions: DEFAULT_PERMISSIONS.lead,
    additionalDirectories: [],
    permissionHandler: async () => ({ behavior: decide, scope: 'once', message: decide === 'deny' ? 'nope' : undefined }),
    logger: nullLogger(),
    runDir: join(work, 'run'),
    ...extra,
  };
}

function collect(session: AgentSession): AgentEvent[] {
  const events: AgentEvent[] = [];
  session.onEvent((e) => events.push(e));
  return events;
}

describe.runIf(isWin)('Claude stream-json driver (protocol fake)', () => {
  const bin = join(FIXTURES, 'fake-claude.cmd');
  const driver = new ClaudeDriver();

  it('detects version, auth status and models', async () => {
    const m = manifest('claude');
    const d = await driver.detect(m, config(bin));
    expect(d).toMatchObject({ installed: true, version: '9.9.9' });
    const auth = await driver.authStatus(m, bin, config(bin));
    expect(auth.state).toBe('authenticated');
    expect(auth.plan).toBe('pro');
    expect(auth.account).toBe('s•••e@example.com');
    const models = await driver.listModels(m, bin, config(bin));
    expect(models.map((x) => x.id)).toEqual(['default', 'fake-model']);
  });

  it('streams a turn, reports quota and context window, keeps the session id', async () => {
    const session = await driver.createSession(manifest('claude'), sessionOptions(bin));
    const events = collect(session);
    const result = await session.send({ text: 'hello there' });
    expect(result.status).toBe('completed');
    expect(result.text).toContain('Echo from fake Claude: hello there');
    expect(events.some((e) => e.type === 'text_delta')).toBe(true);
    expect(events.find((e) => e.type === 'text_completed')).toBeTruthy();
    const rl = events.find((e) => e.type === 'rate_limit');
    expect(rl && rl.type === 'rate_limit' && rl.snapshot.windows.map((w) => w.usedPercent)).toEqual([25, 50]);
    const usage = events.find((e) => e.type === 'usage');
    expect(usage && usage.type === 'usage' && usage.usage.contextWindow).toBe(200000);
    expect(session.nativeSessionId).toBeTruthy();
    // One text item per answer: deltas and the final block must share an item id; no empty reasoning items.
    const completed = events.filter((e) => e.type === 'text_completed');
    expect(completed).toHaveLength(1);
    const deltaIds = new Set(events.filter((e) => e.type === 'text_delta').map((e) => (e.type === 'text_delta' ? e.itemId : '')));
    expect([...deltaIds]).toEqual([completed[0]!.type === 'text_completed' ? completed[0]!.itemId : '']);
    expect(events.some((e) => e.type === 'reasoning_delta' || e.type === 'reasoning_completed')).toBe(false);
    const second = await session.send({ text: 'second turn' });
    expect(second.text).toContain('second turn');
    await session.dispose();
  });

  it('routes permission requests to the host and honors deny', async () => {
    for (const decision of ['allow', 'deny'] as const) {
      const session = await driver.createSession(manifest('claude'), sessionOptions(bin, decision));
      const events = collect(session);
      const res = await session.send({ text: 'please WRITE a file' });
      expect(res.status).toBe('completed');
      const done = events.find((e) => e.type === 'tool_completed');
      expect(done && done.type === 'tool_completed' && done.status).toBe(decision === 'allow' ? 'completed' : 'denied');
      await session.dispose();
    }
  });

  it('interrupts a running turn', async () => {
    const session = await driver.createSession(manifest('claude'), sessionOptions(bin));
    const pending = session.send({ text: 'SLOW answer please' });
    await new Promise((r) => setTimeout(r, 800));
    await session.interrupt();
    const res = await pending;
    expect(res.status).toBe('cancelled');
    await session.dispose();
  });

  it('passes MCP config through a file (token never on the command line)', async () => {
    const argsFile = join(work, 'claude-args.json');
    const opts = sessionOptions(bin, 'allow', {
      mcp: { name: 'murmur', url: 'http://127.0.0.1:1/mcp', token: 'a'.repeat(64), toolTimeoutSec: 60 },
      instructions: 'You are a test agent.',
      config: config(bin, { env: { FAKE_CLAUDE_ARGS_FILE: argsFile } }),
    });
    const session = await driver.createSession(manifest('claude'), opts);
    await session.send({ text: 'hi' });
    const args = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    expect(args).toContain('--mcp-config');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--append-system-prompt-file');
    expect(args.join(' ')).not.toContain('a'.repeat(64));
    const mcpFile = args[args.indexOf('--mcp-config') + 1]!;
    expect(existsSync(mcpFile)).toBe(true);
    await session.dispose();
    expect(existsSync(mcpFile)).toBe(false);
  });
});

describe.runIf(isWin)('Codex app-server driver (protocol fake)', () => {
  const bin = join(FIXTURES, 'fake-codex.cmd');
  const driver = new CodexDriver();

  it('reads account, models and rate limits through app-server', async () => {
    const m = manifest('codex');
    expect((await driver.detect(m, config(bin))).version).toBe('9.9.9');
    const auth = await driver.authStatus(m, bin, config(bin));
    expect(auth).toMatchObject({ state: 'authenticated', method: 'ChatGPT', plan: 'plus' });
    expect((await driver.listModels(m, bin, config(bin))).map((x) => x.id)).toEqual(['gpt-fake']);
    const usage = await driver.usage(m, bin, config(bin));
    expect(usage?.windows.map((w) => `${w.label}:${w.usedPercent}`)).toEqual(['5-hour window:12', 'Weekly window:9']);
  });

  it('runs turns, streams, and resolves approvals both ways', async () => {
    for (const decision of ['allow', 'deny'] as const) {
      const session = await driver.createSession(manifest('codex'), sessionOptions(bin, decision));
      const events = collect(session);
      const res = await session.send({ text: 'RUN the tests' });
      expect(res.status).toBe('completed');
      expect(res.text).toContain('Echo from fake Codex: RUN the tests');
      expect(session.nativeSessionId).toBe('thr_fake_1');
      const tool = events.find((e) => e.type === 'tool_completed');
      expect(tool && tool.type === 'tool_completed' && tool.status).toBe(decision === 'allow' ? 'completed' : 'denied');
      expect(events.some((e) => e.type === 'rate_limit')).toBe(true);
      await session.dispose();
    }
  });

  it('accepts MCP tool elicitations for the Murmuration server and asks the user for other servers', async () => {
    const mcp = { name: 'murmur', url: 'http://127.0.0.1:1/mcp', token: 'b'.repeat(64), toolTimeoutSec: 60 };
    let asked = 0;
    const own = await driver.createSession(manifest('codex'), sessionOptions(bin, 'deny', { mcp, permissionHandler: async () => (asked++, { behavior: 'deny', scope: 'once' }) }));
    const ownEvents = collect(own);
    await own.send({ text: 'ELICIT please' });
    const ownTool = ownEvents.find((e) => e.type === 'tool_completed');
    expect(ownTool && ownTool.type === 'tool_completed' && ownTool.status).toBe('completed');
    expect(asked).toBe(0);
    await own.dispose();

    const foreign = await driver.createSession(manifest('codex'), sessionOptions(bin, 'deny', { mcp, permissionHandler: async () => (asked++, { behavior: 'deny', scope: 'once' }) }));
    const foreignEvents = collect(foreign);
    await foreign.send({ text: 'ELICIT FOREIGN please' });
    const foreignTool = foreignEvents.find((e) => e.type === 'tool_completed');
    expect(foreignTool && foreignTool.type === 'tool_completed' && foreignTool.status).toBe('failed');
    expect(asked).toBe(1);
    await foreign.dispose();
  });

  it('interrupts with turn/interrupt', async () => {
    const session = await driver.createSession(manifest('codex'), sessionOptions(bin));
    const pending = session.send({ text: 'SLOW please' });
    await new Promise((r) => setTimeout(r, 900));
    await session.interrupt();
    expect((await pending).status).toBe('cancelled');
    await session.dispose();
  });
});

describe('CLI probe parsers (formats observed from agy 1.5.26)', () => {
  it('parses `agy models` and `agy usage` output', () => {
    const models = parseCliModels('Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n');
    expect(models).toEqual([
      { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
      { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
    ]);
    const usage = parseCliUsage('Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-15T10:47:33Z\n', 'remaining');
    expect(usage).toEqual([{ label: 'Gemini Models (weekly)', usedPercent: 13, resetsAt: '2026-12-15T10:47:33.000Z' }]);
  });
});

describe.runIf(isWin)('Generic ACP driver (real ACP agent built on the SDK)', () => {
  const bin = join(FIXTURES, 'mock-acp-agent.cmd');
  const m = customAcpManifest({ id: 'mockacp', displayName: 'Mock ACP', command: bin, args: [] });
  const driver = new AcpDriver(nullLogger());

  it('handshakes, reports auth via ACP and discovers models from config options', async () => {
    const t = await driver.test(m, bin, config(bin));
    expect(t.ok).toBe(true);
    expect(t.message).toContain('ACP v1');
    expect((await driver.authStatus(m, bin, config(bin))).state).toBe('authenticated');
    expect((await driver.listModels(m, bin, config(bin))).map((x) => x.id)).toEqual(['m1', 'm2']);
  });

  it('streams, handles permissions and cancellation', async () => {
    const allow = await driver.createSession(m, sessionOptions(bin, 'allow', { model: 'm2' }));
    const events = collect(allow);
    const res = await allow.send({ text: 'PERM check' });
    expect(res.status).toBe('completed');
    expect(res.text).toContain('from mock ACP: PERM check');
    const tool = events.find((e) => e.type === 'tool_completed');
    expect(tool && tool.type === 'tool_completed' && tool.status).toBe('completed');
    expect(events.find((e) => e.type === 'usage')).toBeTruthy();
    await allow.dispose();

    const deny = await driver.createSession(m, sessionOptions(bin, 'deny'));
    const denyEvents = collect(deny);
    await deny.send({ text: 'PERM check' });
    const denied = denyEvents.find((e) => e.type === 'tool_completed');
    expect(denied && denied.type === 'tool_completed' && denied.status).toBe('failed');

    const pending = deny.send({ text: 'SLOW' });
    await new Promise((r) => setTimeout(r, 500));
    await deny.interrupt();
    expect((await pending).status).toBe('cancelled');
    await deny.dispose();
  });
});

/** A real 1×1 PNG (smallest valid file) for image-input tests. */
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe.runIf(isWin)('image inputs reach each CLI in its own format', () => {
  const root = tempDir('images');
  afterAll(() => cleanup(root));
  const png = join(root, 'shot one.png');
  writeFileSync(png, Buffer.from(TINY_PNG_BASE64, 'base64'));

  it('Claude receives base64 image blocks', async () => {
    const bin = join(FIXTURES, 'fake-claude.cmd');
    const session = await new ClaudeDriver().createSession(manifest('claude'), sessionOptions(bin));
    const result = await session.send({ text: 'what is in this picture?', images: [{ path: png, mimeType: 'image/png' }] });
    expect(result.text).toContain('Echo from fake Claude: [saw 1 image(s): image/png] what is in this picture?');
    await session.dispose();
  });

  it('Codex receives localImage items', async () => {
    const bin = join(FIXTURES, 'fake-codex.cmd');
    const session = await new CodexDriver().createSession(manifest('codex'), sessionOptions(bin));
    const result = await session.send({ text: 'describe', images: [{ path: png, mimeType: 'image/png' }] });
    expect(result.text).toContain('Echo from fake Codex: [saw 1 local image(s): shot one.png] describe');
    await session.dispose();
  });
});

describe.runIf(isWin)('superpowers skill pack (guidance-only subset)', () => {
  const root = tempDir('skillpack');
  afterAll(() => cleanup(root));

  it('is written without hooks or scripts and attached per session', async () => {
    const { installSkillPacks } = await import('../src/context/skill-packs.js');
    const { superpowers } = installSkillPacks(join(root, 'data'));
    expect(existsSync(join(superpowers, '.claude-plugin', 'plugin.json'))).toBe(true);
    expect(existsSync(join(superpowers, 'skills', 'verification-before-completion', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(superpowers, 'hooks'))).toBe(false);
    expect(existsSync(join(superpowers, 'skills', 'brainstorming'))).toBe(false);

    // Claude Code: --plugin-dir for this session only.
    const argsFile = join(root, 'claude-args.json');
    const claude = await new ClaudeDriver().createSession(manifest('claude'), sessionOptions(join(FIXTURES, 'fake-claude.cmd'), 'allow', { pluginDirs: [superpowers], config: config(join(FIXTURES, 'fake-claude.cmd'), { env: { FAKE_CLAUDE_ARGS_FILE: argsFile } }) }));
    await claude.send({ text: 'hi' });
    const args = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    expect(args[args.indexOf('--plugin-dir') + 1]).toBe(superpowers);
    await claude.dispose();

    // Codex: extra skill roots on this app-server process only.
    const codex = await new CodexDriver().createSession(manifest('codex'), sessionOptions(join(FIXTURES, 'fake-codex.cmd'), 'allow', { pluginDirs: [superpowers] }));
    const res = await codex.send({ text: 'which skills?' });
    expect(res.text).toContain('[skills: ');
    expect(res.text).toContain('verification-before-completion');
    await codex.dispose();
  });
});
