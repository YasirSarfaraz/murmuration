import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ProviderInfo } from '@alien/shared';
import type { Engine } from '../src/engine.js';
import { cleanup, FIXTURES, initRepo, mockScript, startTestEngine, tempDir, waitFor } from './helpers.js';

const roots: string[] = [];
const engines: Engine[] = [];
afterAll(() => roots.forEach(cleanup));
afterEach(async () => {
  while (engines.length) await engines.pop()!.stop();
});

async function engineWithFakeClaude(dataDir: string) {
  const engine = await startTestEngine(dataDir);
  engines.push(engine);
  engine.providers.configure('claude', { binaryPath: join(FIXTURES, 'fake-claude.cmd'), enabled: true });
  return engine;
}

describe('multiple accounts per provider', () => {
  it('isolates each account in its own home with its own sign-in', async () => {
    const root = tempDir('accounts');
    roots.push(root);
    const engine = await engineWithFakeClaude(join(root, 'data'));
    await engine.providers.refresh('claude', { models: false });
    expect(engine.providers.info('claude')!.auth.state).toBe('authenticated');
    expect(engine.providers.info('claude')!.accounts).toMatchObject({ supported: true, verified: true });

    const work = (await engine.rpc('providers.addAccount', { providerId: 'claude', label: 'Work' })) as ProviderInfo;
    expect(work.id).toBe('claude-work');
    expect(work.displayName).toBe('Claude Code · Work');
    expect(work.account).toMatchObject({ baseId: 'claude', label: 'Work' });
    expect(existsSync(work.account!.home)).toBe(true);
    // The account's CLI runs with its own home; the binary setting is inherited from the base provider.
    expect(engine.providers.config('claude-work').env.CLAUDE_CONFIG_DIR).toBe(work.account!.home);
    expect(engine.providers.config('claude-work').binaryPath).toBe(join(FIXTURES, 'fake-claude.cmd'));
    expect(engine.providers.config('claude').env.CLAUDE_CONFIG_DIR).toBeUndefined();

    await engine.providers.refresh('claude-work', { models: false });
    expect(engine.providers.info('claude-work')!.auth.state).toBe('unauthenticated');
    expect(engine.providers.info('claude')!.auth.state).toBe('authenticated'); // the default account is untouched

    // Signing in runs the CLI's own flow in a terminal with the account's home.
    await engine.rpc('providers.login', { providerId: 'claude-work' });
    await waitFor(() => engine.providers.info('claude-work')!.auth.state === 'authenticated', 20_000, 'account sign-in');
    // Account identifiers are masked in everything the engine reports.
    expect(engine.providers.info('claude-work')!.auth.account).toBe('s•••d@example.com');
    expect(engine.providers.info('claude-work')!.auth.plan).toMatch(/max/i);
    expect(engine.providers.info('claude')!.auth.account).toBe('s•••e@example.com');

    await expect(engine.rpc('providers.addAccount', { providerId: 'claude', label: 'work' })).rejects.toThrow(/already has an account/);
    await expect(engine.rpc('providers.addAccount', { providerId: 'antigravity', label: 'Second' })).rejects.toThrow(/one fixed Windows Credential Manager entry/);
    await expect(engine.rpc('providers.addAccount', { providerId: 'claude-work', label: 'Nested' })).rejects.toThrow(/built-in or custom provider/);

    // Accounts survive a restart.
    await engine.stop();
    engines.pop();
    const again = await engineWithFakeClaude(join(root, 'data'));
    const reloaded = again.providers.info('claude-work')!;
    expect(reloaded.account?.label).toBe('Work');
    expect(again.providers.config('claude-work').env.CLAUDE_CONFIG_DIR).toBe(work.account!.home);

    await again.rpc('providers.removeAccount', { providerId: 'claude-work', deleteHome: true });
    expect(again.providers.info('claude-work')).toBeUndefined();
    expect(existsSync(work.account!.home)).toBe(false);
  });

  it('lets two accounts of the same provider collaborate in one session', async () => {
    const root = tempDir('accounts session');
    roots.push(root);
    const engine = await startTestEngine(join(root, 'data'));
    engines.push(engine);
    const personal = engine.providers.addAccount('mock', 'Personal');
    engine.providers.configure(personal.id, { env: { ALIEN_MOCK_FAST: '1' } });
    const projectDir = join(root, 'acct project');
    initRepo(projectDir);
    const project = await engine.projects.add(projectDir);
    const { session } = await engine.sessions.create({
      projectId: project.id,
      mode: 'lead_workers',
      participants: [
        { providerId: 'mock', id: 'lead', role: 'lead' },
        { providerId: personal.id, id: 'helper', role: 'consultant' },
      ],
    });
    const { taskId } = await engine.sessions.send(session.id, mockScript([{ tool: 'ask_agent', args: { agent: 'helper', question: 'Which account are you?' } }, { say: 'helper said: {{last}}' }]));
    await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 20_000, 'lead turn');
    const outputs = engine.store.listTimeline(session.id).filter((i) => i.data.kind === 'agent_output');
    const helperText = outputs.filter((i) => i.actor === 'helper').map((i) => (i.data.kind === 'agent_output' ? i.data.text : '')).join('\n');
    expect(helperText).toContain(`[mock:${personal.id} account-home=${personal.id}]`);
    const leadText = outputs.filter((i) => i.actor === 'lead').map((i) => (i.data.kind === 'agent_output' ? i.data.text : '')).join('\n');
    expect(leadText).toContain('helper said:');
    expect(leadText).not.toContain('[mock:mock account-home');
    const helper = engine.store.listParticipants(session.id).find((p) => p.id === 'helper')!;
    expect(helper.providerId).toBe(personal.id);
    expect(helper.displayName).toBe('Mock Agent · Personal · helper');
  });
});

describe('quota reported during runs', () => {
  it('survives a restart until its windows reset, labelled with when it was reported', async () => {
    const root = tempDir('usage persist');
    roots.push(root);
    const dataDir = join(root, 'data');
    const first = await startTestEngine(dataDir);
    const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    first.providers.updateUsage({
      providerId: 'claude',
      source: 'Claude Code rate_limit_event',
      updatedAt: new Date().toISOString(),
      windows: [
        { label: '5-hour window', usedPercent: 42, resetsAt: soon },
        { label: 'Weekly window', usedPercent: 10, resetsAt: past },
      ],
    });
    await first.stop();

    const second = await startTestEngine(dataDir);
    engines.push(second);
    const usage = second.providers.info('claude')!.usage!;
    expect(usage.windows.map((w) => [w.label, w.usedPercent])).toEqual([['5-hour window', 42]]); // the reset window is dropped
    expect(usage.note).toMatch(/^Last reported /);
  });
});
