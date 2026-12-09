import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSIONS, type CollaborationMode, type Project, type Task, type WorkflowDefinition } from '@alien/shared';
import type { Engine } from '../src/engine.js';
import { chooseMode, parseVerdict } from '../src/workflows/builtin.js';
import { validateWorkflow } from '../src/workflows/runner.js';
import { cleanup, initRepo, startTestEngine, tempDir, waitFor } from './helpers.js';

const roots: string[] = [];
const engines: Engine[] = [];
afterAll(() => roots.forEach(cleanup));
afterEach(async () => {
  while (engines.length) await engines.pop()!.stop();
});

/** A mock directive fence that only the participant with `handle` executes. */
const script = (handle: string, steps: unknown[]) => '```mock:' + handle + '\n' + JSON.stringify({ steps }) + '\n```';

/** Verification used by the tests: passes only when impl.txt exists in the directory it runs in. */
const CHECK_JS = "const fs = require('fs');\nif (!fs.existsSync('impl.txt')) { console.error('impl.txt missing'); process.exit(1); }\nconsole.log('ok');\n";

type Who = { id: string; role: 'lead' | 'worker' | 'reviewer' | 'judge' | 'consultant'; write?: boolean };

async function setup(mode: CollaborationMode, who: Who[], opts: { settings?: Record<string, unknown>; testCommand?: string } = {}) {
  const root = tempDir('workflows');
  roots.push(root);
  const engine = await startTestEngine(join(root, 'data'));
  engines.push(engine);
  const projectDir = join(root, 'wf project');
  initRepo(projectDir, { 'README.md': '# demo\n', 'check.js': CHECK_JS });
  let project: Project = await engine.projects.add(projectDir);
  if (opts.testCommand) project = engine.projects.update(project.id, { settings: { testCommand: opts.testCommand } });
  const detail = await engine.sessions.create({
    projectId: project.id,
    mode,
    participants: who.map((w) => ({
      providerId: 'mock',
      id: w.id,
      role: w.role,
      permissions: w.write ? { ...DEFAULT_PERMISSIONS.worker } : undefined,
    })),
    settings: opts.settings as never,
  });
  return { engine, project, session: detail.session };
}

const notes = (engine: Engine, sessionId: string) =>
  engine.store
    .listTimeline(sessionId)
    .filter((i) => i.data.kind === 'status')
    .map((i) => (i.data.kind === 'status' ? i.data.text : ''));

const userMessages = (engine: Engine, sessionId: string) => engine.store.listTimeline(sessionId).filter((i) => i.data.kind === 'message' && i.actor === 'user');

const steps = (engine: Engine, sessionId: string): Task[] => engine.store.listTasks(sessionId).filter((t) => t.kind !== 'user_turn');

async function finished(engine: Engine, sessionId: string, timeoutMs = 30_000) {
  await waitFor(() => !engine.workflows.isActive(sessionId), timeoutMs, 'workflow to finish');
  await waitFor(() => engine.store.getSession(sessionId)?.status !== 'running', 5_000, 'session to settle');
}

describe('workflow modes (mock agents, real engine)', () => {
  it('review mode: lead implements, reviewer approves, goal recorded once', async () => {
    const { engine, project, session } = await setup('review', [
      { id: 'lead', role: 'lead' },
      { id: 'reviewer', role: 'reviewer' },
    ]);
    const goal = [
      'Add a feature flag module.',
      script('lead', [{ write: { path: 'src/flags.ts', content: 'export const flags = {};\n' } }, { say: 'Added src/flags.ts.\n<SUMMARY>Created src/flags.ts with an empty flags map.</SUMMARY>' }]),
      script('reviewer', [{ say: 'Checked src/flags.ts: fine.\nVERDICT: APPROVE' }]),
    ].join('\n');
    const res = await engine.sessions.send(session.id, goal);
    expect(res.workflowRunId).toMatch(/^wf/);
    expect(res.taskId).toBeUndefined();
    await finished(engine, session.id);

    const all = steps(engine, session.id);
    expect(all.map((t) => `${t.assignee}:${t.title}`)).toEqual(['lead:Implement', 'reviewer:Review (round 1)']);
    expect(all.every((t) => t.status === 'completed')).toBe(true);
    expect(all.every((t) => t.requester === 'system')).toBe(true);
    // The reviewer was told what the implementer did.
    expect(all[1]!.instructions).toContain('Created src/flags.ts with an empty flags map.');
    expect(existsSync(join(project.path, 'src', 'flags.ts'))).toBe(true);
    const n = notes(engine, session.id);
    expect(n.some((t) => t.startsWith('Review mode:'))).toBe(true);
    expect(n.some((t) => /Review round 1: .*reviewer → APPROVE/.test(t))).toBe(true);
    expect(n).toContain('All reviewers approved the change.');
    expect(userMessages(engine, session.id)).toHaveLength(1);
    expect(engine.store.getSession(session.id)!.status).toBe('idle');
  });

  it('review mode: requested changes loop until the round limit', async () => {
    const { engine, session } = await setup('review', [{ id: 'lead', role: 'lead' }, { id: 'reviewer', role: 'reviewer' }], { settings: { reviewRounds: 2 } });
    const goal = ['Tighten input validation.', script('lead', [{ say: '<SUMMARY>Validation tightened.</SUMMARY>' }]), script('reviewer', [{ say: 'Missing a null check in parse().\nVERDICT: CHANGES_REQUESTED' }])].join('\n');
    await engine.sessions.send(session.id, goal);
    await finished(engine, session.id);
    expect(steps(engine, session.id).map((t) => t.title)).toEqual(['Implement', 'Review (round 1)', 'Address review (round 1)', 'Review (round 2)']);
    const fix = steps(engine, session.id)[2]!;
    expect(fix.instructions).toContain('Missing a null check in parse().');
    expect(notes(engine, session.id)).toContain('Review limit (2 rounds) reached with open findings — see the last review.');
  });

  it('debate mode: openings, a rebuttal round and a synthesis by the lead', async () => {
    const { engine, session } = await setup('debate', [{ id: 'lead', role: 'lead' }, { id: 'critic', role: 'consultant' }], { settings: { debateRounds: 1 } });
    const goal = ['Should we use SQLite or Postgres for local storage?', script('lead', [{ say: 'SQLite: embedded, no server.' }]), script('critic', [{ say: 'Postgres only if we need concurrency.' }])].join('\n');
    await engine.sessions.send(session.id, goal);
    await finished(engine, session.id);
    const titles = steps(engine, session.id).map((t) => `${t.assignee}:${t.title}`);
    expect(titles.filter((t) => t.endsWith(':Opening analysis')).sort()).toEqual(['critic:Opening analysis', 'lead:Opening analysis']);
    expect(titles.filter((t) => t.endsWith(':Debate round 1')).sort()).toEqual(['critic:Debate round 1', 'lead:Debate round 1']);
    expect(titles[titles.length - 1]).toBe('lead:Synthesis');
    // Each rebuttal sees the other side's position.
    const leadRebuttal = steps(engine, session.id).find((t) => t.assignee === 'lead' && t.title === 'Debate round 1')!;
    expect(leadRebuttal.instructions).toContain('Postgres only if we need concurrency.');
    expect(steps(engine, session.id).every((t) => !t.writeAccess)).toBe(true);
  });

  it('parallel mode: isolated worktrees, per-branch verification, then a comparison', async () => {
    const { engine, project, session } = await setup('parallel', [{ id: 'lead', role: 'lead' }, { id: 'alt', role: 'worker', write: true }], { testCommand: 'node check.js' });
    const goal = [
      'Create impl.txt describing the approach.',
      script('lead', [{ write: { path: 'impl.txt', content: 'approach A\n' } }, { say: '<SUMMARY>Approach A.</SUMMARY>' }]),
      script('alt', [{ write: { path: 'impl.txt', content: 'approach B\n' } }, { say: '<SUMMARY>Approach B.</SUMMARY>' }]),
    ].join('\n');
    await engine.sessions.send(session.id, goal);
    await finished(engine, session.id);

    const impls = steps(engine, session.id).filter((t) => t.title === 'Independent implementation');
    expect(impls).toHaveLength(2);
    expect(impls.every((t) => t.status === 'completed' && t.worktreeId)).toBe(true);
    const trees = impls.map((t) => engine.store.getWorktree(t.worktreeId!)!);
    expect(new Set(trees.map((w) => w.path)).size).toBe(2);
    expect(new Set(trees.map((w) => w.branch)).size).toBe(2);
    // Isolation: the main checkout is untouched; each branch has its own version.
    expect(existsSync(join(project.path, 'impl.txt'))).toBe(false);
    const tests = engine.store.listTimeline(session.id).filter((i) => i.data.kind === 'test');
    expect(tests).toHaveLength(2);
    expect(tests.every((i) => i.data.kind === 'test' && i.data.passed && i.data.command === 'node check.js')).toBe(true);
    const compare = steps(engine, session.id).find((t) => t.title === 'Compare implementations')!;
    expect(compare.assignee).toBe('lead');
    expect(compare.instructions).toContain('node check.js → PASSED');
    expect(compare.instructions).toContain(trees[0]!.branch);
  });

  it('consensus mode: proposals judged on evidence, verdict names the winner', async () => {
    const { engine, session } = await setup('consensus', [
      { id: 'lead', role: 'lead' },
      { id: 'alpha', role: 'worker', write: true },
      { id: 'beta', role: 'worker', write: true },
    ]);
    const goal = [
      'Propose a caching layer.',
      script('alpha', [{ say: '<SUMMARY>LRU cache.</SUMMARY>' }]),
      script('beta', [{ say: '<SUMMARY>TTL cache.</SUMMARY>' }]),
      script('lead', [{ say: 'Beta handles expiry, which the spec needs.\nVERDICT: beta' }]),
    ].join('\n');
    await engine.sessions.send(session.id, goal);
    await finished(engine, session.id);
    const proposals = steps(engine, session.id).filter((t) => t.title === 'Proposal');
    expect(proposals.map((t) => t.assignee).sort()).toEqual(['alpha', 'beta']);
    expect(notes(engine, session.id).some((t) => t.startsWith('Judge Mock Agent · lead selected Mock Agent · beta'))).toBe(true);
  });

  it('custom workflow: plan → build → verify → review with templates', async () => {
    const { engine, session } = await setup('custom', [{ id: 'lead', role: 'lead' }, { id: 'reviewer', role: 'reviewer' }], { testCommand: 'node check.js' });
    const goal = [
      'Ship impl.txt.',
      script('lead', [{ write: { path: 'impl.txt', content: 'done\n' } }, { say: '<SUMMARY>Wrote impl.txt.</SUMMARY>' }]),
      script('reviewer', [{ say: 'Reviewed.' }]),
    ].join('\n');
    const { workflowRunId } = (await engine.rpc('sessions.runWorkflow', { sessionId: session.id, content: goal, workflowId: 'wf_builtin_plan_build_review' })) as { workflowRunId: string };
    expect(workflowRunId).toMatch(/^wf/);
    await finished(engine, session.id);
    const all = steps(engine, session.id);
    expect(all.map((t) => `${t.assignee}:${t.title}`)).toEqual(['lead:Plan', 'lead:Implement', 'reviewer:Independent review']);
    const review = all[2]!;
    expect(review.instructions).toContain('Wrote impl.txt.'); // {{steps.build.summary}}
    expect(review.instructions).toContain('node check.js: PASSED'); // {{steps.build.verification}}
    expect(notes(engine, session.id)).toContain('Workflow “Plan → build → verify → review” completed.');
  });

  it('custom workflow: failed verification stops dependent steps', async () => {
    const { engine, session } = await setup('custom', [{ id: 'lead', role: 'lead' }, { id: 'reviewer', role: 'reviewer' }], { testCommand: 'node check.js' });
    const goal = ['Ship impl.txt.', script('lead', [{ say: 'I forgot to write the file.' }])].join('\n');
    await engine.rpc('sessions.runWorkflow', { sessionId: session.id, content: goal, workflowId: 'wf_builtin_plan_build_review' });
    await finished(engine, session.id);
    expect(steps(engine, session.id).map((t) => t.title)).toEqual(['Plan', 'Implement']);
    const tests = engine.store.listTimeline(session.id).filter((i) => i.data.kind === 'test');
    expect(tests).toHaveLength(1);
    expect(tests[0]!.data.kind === 'test' && tests[0]!.data.passed).toBe(false);
    expect(notes(engine, session.id)).toContain('Verification failed in step “Implement”; dependent steps were not started.');
  });

  it('stop cancels a running workflow before later steps start', async () => {
    const { engine, session } = await setup('review', [{ id: 'lead', role: 'lead' }, { id: 'reviewer', role: 'reviewer' }]);
    await engine.sessions.send(session.id, ['Slow change.', script('lead', [{ sleep: 20_000 }, { say: 'done' }])].join('\n'));
    await waitFor(() => steps(engine, session.id).find((t) => t.title === 'Implement' && t.status === 'running'), 10_000, 'implement step running');
    await engine.sessions.stop(session.id);
    await finished(engine, session.id, 10_000);
    expect(steps(engine, session.id).map((t) => t.title)).toEqual(['Implement']);
    expect(steps(engine, session.id)[0]!.status).toBe('cancelled');
  });

  it('a message addressed to one agent bypasses the workflow', async () => {
    const { engine, session } = await setup('review', [{ id: 'lead', role: 'lead' }, { id: 'reviewer', role: 'reviewer' }]);
    const res = await engine.sessions.send(session.id, 'Quick question for you', 'reviewer');
    expect(res.taskId).toBeTruthy();
    expect(res.workflowRunId).toBeUndefined();
    await waitFor(() => engine.store.getTask(res.taskId!)?.status === 'completed', 10_000, 'direct turn');
    expect(engine.workflows.isActive(session.id)).toBe(false);
  });

  it('automatic mode picks review for a review request and explains why', async () => {
    const { engine, session } = await setup('automatic', [{ id: 'lead', role: 'lead' }, { id: 'reviewer', role: 'reviewer' }]);
    await engine.sessions.send(session.id, ['Please review the error handling.', script('reviewer', [{ say: 'VERDICT: APPROVE' }])].join('\n'));
    await finished(engine, session.id);
    const n = notes(engine, session.id);
    expect(n.some((t) => t.startsWith('Automatic mode chose “review” because the request asks for a review'))).toBe(true);
    expect(n).toContain('All reviewers approved the change.');
  });
});

describe('workflow definitions', () => {
  const wf = (steps: WorkflowDefinition['steps']): WorkflowDefinition => ({ id: 'x', name: 'x', description: '', builtin: false, steps, createdAt: '', updatedAt: '' });
  const s = (id: string, dependsOn: string[] = []) => ({ id, title: id, assignee: '@lead', prompt: id, dependsOn, worktree: false, writeAccess: false });

  it('validates ids, dependencies and cycles', () => {
    expect(() => validateWorkflow(wf([s('a'), s('b', ['a'])]))).not.toThrow();
    expect(() => validateWorkflow(wf([s('a'), s('a')]))).toThrow(/Duplicate/);
    expect(() => validateWorkflow(wf([s('a', ['missing'])]))).toThrow(/unknown step/);
    expect(() => validateWorkflow(wf([s('a', ['b']), s('b', ['a'])]))).toThrow(/cycle/);
  });

  it('protects built-ins and validates saved workflows through RPC', async () => {
    const root = tempDir('wfdefs');
    roots.push(root);
    const engine = await startTestEngine(join(root, 'data'));
    engines.push(engine);
    const list = (await engine.rpc('workflows.list', {})) as WorkflowDefinition[];
    expect(list.filter((w) => w.builtin).length).toBeGreaterThanOrEqual(3);
    await expect(engine.rpc('workflows.delete', { workflowId: 'wf_builtin_plan_build_review' })).rejects.toThrow(/cannot be deleted/);
    await expect(engine.rpc('workflows.save', { workflow: { ...list[0]!, name: 'changed' } })).rejects.toThrow(/cannot be changed/);
    await expect(engine.rpc('workflows.save', { workflow: wf([s('a', ['b']), s('b', ['a'])]) })).rejects.toThrow(/cycle/);
    const saved = (await engine.rpc('workflows.save', { workflow: { ...wf([s('a'), s('b', ['a'])]), id: '' } })) as WorkflowDefinition;
    expect(saved.id).toMatch(/^wf/);
    expect(saved.builtin).toBe(false);
  });

  it('parses verdicts and chooses modes with explainable rules', () => {
    expect(parseVerdict('Looks fine.\nVERDICT: approve')).toBe('APPROVE');
    expect(parseVerdict('Quoting "VERDICT: APPROVE" from the rules...\nVERDICT: CHANGES_REQUESTED')).toBe('CHANGES_REQUESTED');
    expect(parseVerdict('no verdict')).toBeUndefined();
    const p = (id: string, providerId = 'mock') => ({ id, providerId, permissions: DEFAULT_PERMISSIONS.worker }) as never;
    const available = new Set(['mock']);
    expect(chooseMode('review my change', [p('a')], available).mode).toBe('single');
    expect(chooseMode('please review my change', [p('a'), p('b')], available).mode).toBe('review');
    expect(chooseMode('compare REST vs gRPC trade-offs', [p('a'), p('b')], available).mode).toBe('debate');
    expect(chooseMode('build competing implementations of the parser', [p('a'), p('b')], available).mode).toBe('consensus');
    expect(chooseMode('fix the login bug', [p('a'), p('b')], available).mode).toBe('lead_workers');
    expect(chooseMode('please review', [p('a'), p('b', 'codex')], available).mode).toBe('single');
  });
});

describe('workflow runs survive a restart', () => {
  it('resumes an interrupted review run without redoing finished steps', async () => {
    const root = tempDir('wf restart');
    roots.push(root);
    const dataDir = join(root, 'data');
    const first = await startTestEngine(dataDir);
    const projectDir = join(root, 'restart project');
    initRepo(projectDir, { 'README.md': '# demo\n' });
    const project = await first.projects.add(projectDir);
    const { session } = await first.sessions.create({
      projectId: project.id,
      mode: 'review',
      participants: [
        { providerId: 'mock', id: 'lead', role: 'lead' },
        { providerId: 'mock', id: 'reviewer', role: 'reviewer' },
      ],
    });
    const goal = ['Add a changelog entry.', script('lead', [{ say: '<SUMMARY>Changelog updated.</SUMMARY>' }]), script('reviewer', [{ sleep: 2500 }, { say: 'Fine.\nVERDICT: APPROVE' }])].join('\n');
    const { workflowRunId } = await first.sessions.send(session.id, goal);
    await waitFor(() => first.store.listTasks(session.id).find((t) => t.title === 'Review (round 1)' && t.status === 'running'), 15_000, 'review step running');
    await first.stop(); // the app closes mid-run

    const second = await startTestEngine(dataDir);
    engines.push(second);
    const runs = (await second.rpc('workflows.runs', { sessionId: session.id })) as { id: string; status: string }[];
    expect(runs.map((r) => [r.id, r.status])).toEqual([[workflowRunId, 'interrupted']]);
    expect(second.store.getSession(session.id)!.status).toBe('interrupted');

    await second.rpc('sessions.resume', { sessionId: session.id });
    await waitFor(() => second.store.getWorkflowRun(workflowRunId!)?.status === 'completed', 30_000, 'resumed run to complete');
    const titles = second.store.listTasks(session.id).map((t) => `${t.title}:${t.status}`);
    expect(titles.filter((t) => t.startsWith('Implement:'))).toEqual(['Implement:completed']); // reused, not redone
    expect(titles).toContain('Review (round 1):completed');
    // The review cut short by the shutdown was not treated as a result: no fix step started on it.
    expect(titles.some((t) => t.startsWith('Address review'))).toBe(false);
    expect(titles).toContain('Review (round 1):cancelled');
    const cut = second.store.listTasks(session.id).find((t) => t.title === 'Review (round 1)' && t.status === 'cancelled');
    expect(cut?.error).toBe('Stopped because Murmuration closed');
    const n = notes(second, session.id);
    expect(n.some((t) => t.startsWith('Resuming the Implement & review run'))).toBe(true);
    expect(n.some((t) => t.startsWith('Reusing finished step “Implement”'))).toBe(true);
    // The review that was cut short continued with that context instead of starting from nothing.
    expect(n.some((t) => t.startsWith('Continuing interrupted step “Review (round 1)”'))).toBe(true);
    const rerun = second.store.listTasks(session.id).find((t) => t.title === 'Review (round 1)' && t.status === 'completed');
    expect(rerun?.instructions).toMatch(/^This step was interrupted before it finished/);
    expect(rerun?.instructions).toContain('Independently review the implementation'); // original instructions kept
    expect(n).toContain('All reviewers approved the change.');
    await waitFor(() => second.store.getSession(session.id)?.status === 'idle', 5_000, 'session idle');
  });

  it('a user stop ends the run at the step boundary instead of building on the cancelled step', async () => {
    const root = tempDir('wf stop');
    roots.push(root);
    const engine = await startTestEngine(join(root, 'data'));
    engines.push(engine);
    const projectDir = join(root, 'stop project');
    initRepo(projectDir, { 'README.md': '# demo\n' });
    const project = await engine.projects.add(projectDir);
    const { session } = await engine.sessions.create({
      projectId: project.id,
      mode: 'review',
      participants: [
        { providerId: 'mock', id: 'lead', role: 'lead' },
        { providerId: 'mock', id: 'reviewer', role: 'reviewer' },
      ],
    });
    const goal = ['Add a changelog entry.', script('lead', [{ say: '<SUMMARY>Changelog updated.</SUMMARY>' }]), script('reviewer', [{ sleep: 5000 }, { say: 'VERDICT: APPROVE' }])].join('\n');
    const { workflowRunId } = await engine.sessions.send(session.id, goal);
    await waitFor(() => engine.store.listTasks(session.id).find((t) => t.title === 'Review (round 1)' && t.status === 'running'), 15_000, 'review step running');
    await engine.rpc('sessions.stop', { sessionId: session.id });
    await waitFor(() => engine.store.getWorkflowRun(workflowRunId!)?.status === 'cancelled', 10_000, 'run cancelled');
    await new Promise((r) => setTimeout(r, 300));
    const titles = engine.store.listTasks(session.id).map((t) => t.title);
    expect(titles.some((t) => t.startsWith('Address review'))).toBe(false);
    expect(notes(engine, session.id).some((t) => /failed|could not run/i.test(t))).toBe(false); // a stop is not a failure
  });
});
