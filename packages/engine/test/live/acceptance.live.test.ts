/**
 * LIVE acceptance tests against the user's real, signed-in agent CLIs. Opt-in: ALIEN_LIVE_TESTS=1.
 * They consume a small amount of subscription quota. Approvals are auto-granted ONLY inside the throwaway scratch
 * repository created here, and every decision is printed.
 *
 * Optional overrides: ALIEN_LIVE_CLAUDE_MODEL (default "haiku"), ALIEN_LIVE_CODEX_MODEL (default provider default).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSIONS, type TimelineItem } from '@alien/shared';
import { Engine } from '../../src/engine.js';
import { MemoryCredentialStore } from '../../src/platform/credentials.js';
import { cleanup, initRepo, tempDir, waitFor } from '../helpers.js';

const LIVE = process.env.ALIEN_LIVE_TESTS === '1';
const CLAUDE_MODEL = process.env.ALIEN_LIVE_CLAUDE_MODEL ?? 'haiku';
const CODEX_MODEL = process.env.ALIEN_LIVE_CODEX_MODEL;

const MATH_JS = `// Small library used by the acceptance test.
function add(a, b) {
  return a + b;
}

module.exports = { add };
`;
const MATH_TEST = `const test = require('node:test');
const assert = require('node:assert');
const { add, multiply } = require('../src/math.js');

test('add', () => assert.strictEqual(add(2, 3), 5));
test('multiply', () => {
  assert.strictEqual(typeof multiply, 'function');
  assert.strictEqual(multiply(4, 5), 20);
  assert.strictEqual(multiply(-2, 3), -6);
});
`;

/** A solid-color RGB PNG built in memory (no image files in the repository). */
function solidPng(size: number, [r, g, b]: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  const pixels = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

function describeTimeline(items: TimelineItem[]): string {
  return items
    .map((i) => {
      const d = i.data as unknown as Record<string, unknown>;
      const text = (d.text ?? d.title ?? (d.message as { content?: string } | undefined)?.content ?? (d.task as { title?: string } | undefined)?.title ?? (d.approval as { title?: string; status?: string } | undefined)?.title ?? '') as string;
      return `#${i.seq} [${i.actor}] ${i.kind}${d.status ? `(${String(d.status)})` : ''}: ${String(text).replace(/\s+/g, ' ').slice(0, 220)}`;
    })
    .join('\n');
}

describe.runIf(LIVE)('LIVE: Claude Code ↔ Codex collaboration', () => {
  let root: string;
  let engine: Engine;

  beforeAll(async () => {
    root = tempDir('live');
    engine = await Engine.start({
      dataDir: join(root, 'data'),
      credentials: new MemoryCredentialStore(),
      refreshProvidersOnStart: false,
      logLevel: 'info',
      worktreeRoot: join(root, 'wt'),
    });
    await engine.providers.refresh(undefined, { models: false });
    // Auto-approve inside the scratch repository only (there is no human in this test); log every decision.
    engine.bus.subscribe((e) => {
      if (e.type === 'approval.updated' && e.approval.status === 'pending') {
        const decision = e.approval.kind === 'push' || /git push/i.test(e.approval.command ?? '') ? 'deny' : 'allow_once';
        console.log(`[approval] ${e.approval.participantId}: ${e.approval.title} → ${decision}`);
        setTimeout(() => engine.permissions.respond(e.approval.id, decision, 'live test harness'), 50);
      }
    });
  });

  afterAll(async () => {
    await engine?.stop();
    cleanup(root);
  });

  it('isolates additional accounts with the real CLIs (no prompt sent, no quota used)', async () => {
    // Gemini CLI and OpenCode join automatically once they are installed and signed in.
    for (const base of ['claude', 'codex', 'opencode', 'gemini']) {
      if (engine.providers.info(base)?.auth.state !== 'authenticated') continue;
      const account = engine.providers.addAccount(base, 'Isolation check');
      await engine.providers.refresh(account.id, { models: false });
      const info = engine.providers.info(account.id)!;
      console.log(`${account.id}: ${info.auth.state} (home ${info.account?.home})`);
      // A brand-new account home has no sign-in, while the default account stays signed in.
      expect(info.auth.state).toBe('unauthenticated');
      expect(engine.providers.info(base)!.auth.state).toBe('authenticated');
      expect((await engine.providers.removeAccount(account.id, true)).folderDeleted).toBe(true);
    }
  });

  it('attaches the superpowers skill pack to the real CLIs for one session (no prompt sent)', async () => {
    const { installSkillPacks } = await import('../../src/context/skill-packs.js');
    const { ClaudeDriver } = await import('../../src/providers/drivers/claude.js');
    const { codexSkillsProbe } = await import('../../src/providers/drivers/codex.js');
    const { superpowers } = installSkillPacks(join(root, 'packs'));
    if (engine.providers.info('codex')?.auth.state === 'authenticated') {
      const bin = (await engine.providers.binary('codex'))!;
      const probe = await codexSkillsProbe(bin, engine.providers.config('codex'), [join(superpowers, 'skills')], root);
      console.log(`codex skills: ${probe.names.filter((n) => /verification|debugging|test-driven|review|plans/.test(n)).join(', ')} errors: ${probe.errors.length}`);
      // Skills may be namespaced by the pack's plugin name, e.g. "superpowers-guidance:verification-before-completion".
      expect(probe.names.some((n) => n.endsWith('verification-before-completion'))).toBe(true);
    }
    if (engine.providers.info('claude')?.auth.state === 'authenticated') {
      const bin = (await engine.providers.binary('claude'))!;
      const init = await new ClaudeDriver().initializeWithPlugins(bin, engine.providers.config('claude'), [superpowers]);
      const text = JSON.stringify(init ?? {});
      console.log(`claude initialize mentions the pack: ${text.includes('verification-before-completion')}`);
      expect(text).toContain('verification-before-completion');
    }
  });

  it('hands an attached image to the real Claude Code and Codex (one short prompt each)', async () => {
    const repo = join(root, 'image repo');
    initRepo(repo, { 'README.md': '# image check\n' });
    const project = await engine.projects.add(repo);
    const png = solidPng(64, [220, 20, 30]).toString('base64'); // solid red
    let ran = 0;
    for (const id of ['claude', 'codex'] as const) {
      if (engine.providers.info(id)?.auth.state !== 'authenticated') continue;
      ran++;
      const { session } = await engine.sessions.create({
        projectId: project.id,
        mode: 'single',
        participants: [{ providerId: id, role: 'lead', model: id === 'claude' ? CLAUDE_MODEL : CODEX_MODEL }],
      });
      const image = (await engine.rpc('attachments.add', { sessionId: session.id, name: 'swatch.png', mimeType: 'image/png', data: png })) as { id: string };
      const { taskId } = (await engine.rpc('sessions.send', {
        sessionId: session.id,
        content: 'What single color fills the attached image? Answer with one lowercase word and nothing else. Do not use any tools.',
        images: [image.id],
      })) as { taskId: string };
      const task = await waitFor(() => {
        const t = engine.store.getTask(taskId);
        return t && ['completed', 'failed', 'cancelled', 'timed_out'].includes(t.status) ? t : undefined;
      }, 5 * 60_000, `${id} image turn`);
      const answer = (task.resultFull ?? '').trim();
      console.log(`${id} sees: ${JSON.stringify(answer.slice(0, 120))}`);
      if (process.env.ALIEN_LIVE_OUT) {
        mkdirSync(process.env.ALIEN_LIVE_OUT, { recursive: true });
        writeFileSync(join(process.env.ALIEN_LIVE_OUT, `${id}-image-answer.txt`), `${task.status}: ${answer}`, 'utf8');
      }
      expect(task.status).toBe('completed');
      expect(answer.toLowerCase()).toContain('red');
    }
    expect(ran, 'Claude Code or Codex must be signed in for this test').toBeGreaterThan(0);
  });

  it('detects the installed, signed-in providers', () => {
    for (const id of ['claude', 'codex']) {
      const p = engine.providers.info(id)!;
      console.log(`${id}: install=${p.install.state} ${p.install.version ?? ''} auth=${p.auth.state} plan=${p.auth.plan ?? '-'}`);
      expect(p.install.state).toBe('installed');
      expect(p.auth.state).toBe('authenticated');
    }
  });

  type Live = 'claude' | 'codex' | 'antigravity' | 'opencode' | 'gemini';
  async function scenario(primary: Live, helper: Live) {
    const repo = join(root, `${primary}-${helper} repo`);
    initRepo(repo, {
      'package.json': JSON.stringify({ name: 'live-demo', version: '1.0.0', private: true, scripts: { test: 'node --test' } }, null, 2),
      'src/math.js': MATH_JS,
      'test/math.test.js': MATH_TEST,
    });
    const project = await engine.projects.add(repo);
    const model = (id: string) => (id === 'claude' ? CLAUDE_MODEL : id === 'codex' ? CODEX_MODEL : undefined);
    const { session } = await engine.sessions.create({
      projectId: project.id,
      mode: 'lead_workers',
      participants: [
        { providerId: primary, role: 'lead', model: model(primary) },
        { providerId: helper, role: 'consultant', model: model(helper), permissions: { ...DEFAULT_PERMISSIONS.consultant } },
      ],
    });
    const prompt = [
      'Add a `multiply(a, b)` function to src/math.js (export it next to `add`) so the tests in test/math.test.js pass.',
      `Before you finish, use the \`ask_agent\` tool of the \`murmur\` MCP server to ask \`${helper}\` for a brief review of your multiply implementation, and take its feedback into account.`,
      'Run `npm test` to verify. Keep your final answer short and mention what the other agent said.',
    ].join('\n');
    const started = Date.now();
    const { taskId } = await engine.sessions.send(session.id, prompt);
    const task = await waitFor(() => {
      const t = engine.store.getTask(taskId!);
      return t && ['completed', 'failed', 'cancelled', 'timed_out'].includes(t.status) ? t : undefined;
    }, 25 * 60_000, `${primary} turn`);
    await engine.collab.drain(60_000);
    const timeline = engine.store.listTimeline(session.id);
    const report = `===== ${primary} primary · ${helper} helper · ${Math.round((Date.now() - started) / 1000)} s =====\n${describeTimeline(timeline)}\n`;
    console.log(`\n${report}`);
    if (process.env.ALIEN_LIVE_OUT) {
      mkdirSync(process.env.ALIEN_LIVE_OUT, { recursive: true });
      writeFileSync(join(process.env.ALIEN_LIVE_OUT, `${primary}-primary-timeline.txt`), report, 'utf8');
    }
    expect(task.status).toBe('completed');

    const consultation = engine.store.listTasks(session.id).find((t) => t.kind === 'consultation');
    expect(consultation, 'the primary agent should consult the helper through ask_agent').toBeTruthy();
    expect(consultation!.requester).toBe(primary);
    expect(consultation!.assignee).toBe(helper);
    expect(consultation!.status).toBe('completed');
    expect((consultation!.resultFull ?? '').length).toBeGreaterThan(20);
    const messages = engine.store.listMessages(session.id).map((m) => `${m.from}->${m.to}:${m.type}`);
    expect(messages).toEqual(expect.arrayContaining([`${primary}->${helper}:consultation`, `${helper}->${primary}:response`]));

    const source = readFileSync(join(repo, 'src', 'math.js'), 'utf8');
    expect(source).toMatch(/multiply/);
    const tests = await engine.rpc('tests.run', { sessionId: session.id });
    console.log(`npm test → ${(tests as { passed: boolean }).passed ? 'PASS' : 'FAIL'}`);
    expect((tests as { passed: boolean }).passed).toBe(true);
    return session.id;
  }

  it('Claude as primary consults Codex, incorporates its answer and passes the tests', async () => {
    await scenario('claude', 'codex');
  });

  const agyReady = () => {
    const p = engine.providers.info('antigravity');
    return p?.install.state === 'installed' && p.auth.state === 'authenticated';
  };

  it('Google Antigravity CLI answers the ACP handshake (no prompt sent)', async (ctx) => {
    if (!agyReady()) return ctx.skip();
    const t = await engine.providers.test('antigravity');
    console.log(`antigravity test: ${t.ok} ${t.message}`);
    expect(t.ok).toBe(true);
    const info = engine.providers.info('antigravity')!;
    console.log(`antigravity models: ${info.models.map((m) => m.id).join(', ')} · usage: ${JSON.stringify(info.usage?.windows)}`);
  });

  it('Claude as primary asks Google Antigravity for an independent review', async (ctx) => {
    if (!agyReady()) return ctx.skip();
    await scenario('claude', 'antigravity');
  });

  it('Antigravity as primary consults Claude through the collaboration tools', async (ctx) => {
    if (!agyReady() || engine.providers.info('claude')?.auth.state !== 'authenticated') return ctx.skip();
    await scenario('antigravity', 'claude');
  });

  it('Codex as primary consults Claude, incorporates its answer and passes the tests', async () => {
    await scenario('codex', 'claude');
  });

  // OpenCode and Gemini CLI: skipped until installed and signed in (then they verify the same way as the others).
  for (const id of ['opencode', 'gemini'] as const) {
    const signedIn = () => {
      const p = engine.providers.info(id);
      return p?.install.state === 'installed' && p.auth.state === 'authenticated';
    };
    it(`${id} answers the ACP handshake (no prompt sent)`, async (ctx) => {
      if (!signedIn()) return ctx.skip();
      const t = await engine.providers.test(id);
      console.log(`${id} test: ${t.ok} ${t.message} · models: ${engine.providers.info(id)!.models.map((m) => m.id).join(', ')}`);
      expect(t.ok).toBe(true);
    });
    it(`Claude as primary consults ${id}`, async (ctx) => {
      if (!signedIn() || engine.providers.info('claude')?.auth.state !== 'authenticated') return ctx.skip();
      await scenario('claude', id);
    });
    it(`${id} as primary consults Claude through the collaboration tools`, async (ctx) => {
      if (!signedIn() || engine.providers.info('claude')?.auth.state !== 'authenticated') return ctx.skip();
      await scenario(id, 'claude');
    });
  }
});

describe.runIf(LIVE)('LIVE: Antigravity sessions and images', () => {
  const roots: string[] = [];
  const start = (dataDir: string) =>
    Engine.start({ dataDir, credentials: new MemoryCredentialStore(), refreshProvidersOnStart: false, logLevel: 'info', worktreeRoot: join(dataDir, '..', 'wt') });
  const ready = (engine: Engine) => {
    const p = engine.providers.info('antigravity');
    return p?.install.state === 'installed' && p.auth.state === 'authenticated';
  };
  const turn = async (engine: Engine, sessionId: string, content: string, images?: string[]) => {
    const { taskId } = (await engine.rpc('sessions.send', { sessionId, content, ...(images ? { images } : {}) })) as { taskId: string };
    return waitFor(() => {
      const t = engine.store.getTask(taskId);
      return t && ['completed', 'failed', 'cancelled', 'timed_out'].includes(t.status) ? t : undefined;
    }, 5 * 60_000, 'antigravity turn');
  };

  afterAll(() => roots.forEach((r) => cleanup(r)));

  it('resumes its own native session after the engine restarts', async (ctx) => {
    const root = tempDir('live agy resume');
    roots.push(root);
    const dataDir = join(root, 'data');
    const first = await start(dataDir);
    await first.providers.refresh('antigravity', { models: false });
    if (!ready(first)) {
      await first.stop();
      return ctx.skip();
    }
    const repo = join(root, 'repo');
    initRepo(repo, { 'README.md': '# resume check\n' });
    const project = await first.projects.add(repo);
    const { session } = await first.sessions.create({ projectId: project.id, mode: 'single', participants: [{ providerId: 'antigravity', role: 'lead' }] });
    const t1 = await turn(first, session.id, 'Remember this code word for later: PELICAN-42. Do not use any tools. Reply with just OK.');
    expect(t1.status).toBe('completed');
    const before = first.store.listRuns(session.id).map((r) => r.nativeSessionId).filter(Boolean).at(-1);
    await first.stop();

    const second = await start(dataDir);
    await second.providers.refresh('antigravity', { models: false });
    const t2 = await turn(second, session.id, 'What code word did I ask you to remember earlier in this conversation? Do not use any tools. Reply with just the code word.');
    const after = second.store.listRuns(session.id).map((r) => r.nativeSessionId).filter(Boolean).at(-1);
    const answer = (t2.resultFull ?? '').trim();
    const notLoaded = JSON.stringify(second.store.listTimeline(session.id)).includes('could not be loaded');
    console.log(`antigravity native session before ${before} · after ${after} · reload failed: ${notLoaded} · answer ${JSON.stringify(answer.slice(0, 80))}`);
    if (process.env.ALIEN_LIVE_OUT) {
      mkdirSync(process.env.ALIEN_LIVE_OUT, { recursive: true });
      writeFileSync(join(process.env.ALIEN_LIVE_OUT, 'antigravity-resume.txt'), `before=${before}\nafter=${after}\nreloadFailed=${notLoaded}\nanswer=${answer}\n`, 'utf8');
    }
    await second.stop();
    expect(t2.status).toBe('completed');
    expect(before).toBeTruthy();
    expect(after).toBe(before); // the same native session, loaded with session/load
    expect(notLoaded).toBe(false);
    expect(answer.toUpperCase()).toContain('PELICAN-42');
  });

  it('either sees an attached image or the app says it cannot', async (ctx) => {
    const root = tempDir('live agy image');
    roots.push(root);
    const engine = await start(join(root, 'data'));
    try {
      await engine.providers.refresh('antigravity', { models: false });
      if (!ready(engine)) return ctx.skip();
      const repo = join(root, 'repo');
      initRepo(repo, { 'README.md': '# image check\n' });
      const project = await engine.projects.add(repo);
      const { session } = await engine.sessions.create({ projectId: project.id, mode: 'single', participants: [{ providerId: 'antigravity', role: 'lead' }] });
      const image = (await engine.rpc('attachments.add', { sessionId: session.id, name: 'swatch.png', mimeType: 'image/png', data: solidPng(64, [220, 20, 30]).toString('base64') })) as { id: string };
      const t = await turn(engine, session.id, 'What single color fills the attached image? If you cannot see an image, reply NO-IMAGE. Answer with one lowercase word and nothing else. Do not use any tools.', [image.id]);
      const answer = (t.resultFull ?? '').trim();
      const refused = JSON.stringify(engine.store.listTimeline(session.id)).includes('does not accept images');
      console.log(`antigravity image: refused by app=${refused} · answer ${JSON.stringify(answer.slice(0, 80))}`);
      if (process.env.ALIEN_LIVE_OUT) {
        mkdirSync(process.env.ALIEN_LIVE_OUT, { recursive: true });
        writeFileSync(join(process.env.ALIEN_LIVE_OUT, 'antigravity-image.txt'), `refusedByApp=${refused}\nanswer=${answer}\n`, 'utf8');
      }
      expect(t.status).toBe('completed');
      // Honest either way: it names the color, or the app told the user the image was not sent.
      if (!refused) expect(answer.toLowerCase()).toContain('red');
    } finally {
      await engine.stop();
    }
  });
});
