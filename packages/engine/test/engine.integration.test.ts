import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { DEFAULT_PERMISSIONS, newId, nowIso, type Project, type SessionDetail } from '@alien/shared';
import type { Engine } from '../src/engine.js';
import { cleanup, initRepo, mockScript, startTestEngine, tempDir, waitFor } from './helpers.js';

const roots: string[] = [];
const engines: Engine[] = [];
afterAll(() => roots.forEach(cleanup));
afterEach(async () => {
  while (engines.length) await engines.pop()!.stop();
});

async function setup(opts: { git?: boolean; helperCanDelegate?: boolean; settings?: Record<string, unknown> } = {}) {
  const root = tempDir('engine');
  roots.push(root);
  const engine = await startTestEngine(join(root, 'data'));
  engines.push(engine);
  const projectDir = join(root, 'my project');
  if (opts.git !== false) initRepo(projectDir, { 'README.md': '# demo\n', 'src/app.ts': 'export const x = 1;\n' });
  else {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(projectDir, { recursive: true });
  }
  const project: Project = await engine.projects.add(projectDir);
  const detail: SessionDetail = await engine.sessions.create({
    projectId: project.id,
    mode: 'lead_workers',
    participants: [
      { providerId: 'mock', id: 'lead', role: 'lead' },
      { providerId: 'mock', id: 'helper', role: 'worker', permissions: { ...DEFAULT_PERMISSIONS.worker, canDelegate: opts.helperCanDelegate ?? false } },
      { providerId: 'mock', id: 'reviewer', role: 'reviewer' },
    ],
    settings: opts.settings as never,
  });
  return { engine, root, project, session: detail.session };
}

const lastOutput = (engine: Engine, sessionId: string, actor: string) =>
  engine.store
    .listTimeline(sessionId)
    .filter((i) => i.actor === actor && i.data.kind === 'agent_output')
    .map((i) => (i.data.kind === 'agent_output' ? i.data.text : ''))
    .pop() ?? '';

describe('engine: unified session with mock agents', () => {
  it('runs a single-agent turn and persists the timeline', async () => {
    const { engine, session } = await setup();
    const { taskId } = await engine.sessions.send(session.id, 'Summarize the repository');
    await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 15_000, 'user turn');
    expect(lastOutput(engine, session.id, 'lead')).toContain('[mock:mock] I reviewed “Summarize the repository”');
    const kinds = engine.store.listTimeline(session.id).map((i) => i.kind);
    expect(kinds).toContain('message');
    expect(kinds).toContain('agent_output');
    const runs = engine.store.listRuns(session.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('completed');
    expect(engine.store.getSession(session.id)!.title).toBe('Summarize the repository');
  });

  it('lets the lead consult another agent synchronously over MCP and use the answer', async () => {
    const { engine, session } = await setup();
    const script = mockScript([
      { say: 'Let me ask helper.' },
      { tool: 'ask_agent', args: { agent: 'helper', question: 'Which index should the users table use?' } },
      { say: 'Helper answered: {{last}}' },
    ]);
    const { taskId } = await engine.sessions.send(session.id, script);
    await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 20_000, 'lead turn');
    const tasks = engine.store.listTasks(session.id);
    const consult = tasks.find((t) => t.kind === 'consultation')!;
    expect(consult).toMatchObject({ requester: 'lead', assignee: 'helper', status: 'completed', depth: 1 });
    expect(consult.resultSummary).toContain('Mock analysis');
    expect(lastOutput(engine, session.id, 'lead')).toContain('Helper answered: Task');
    expect(lastOutput(engine, session.id, 'lead')).toContain('Which index should the users table use?');
    const messages = engine.store.listMessages(session.id);
    expect(messages.map((m) => `${m.from}->${m.to}:${m.type}`)).toEqual(
      expect.arrayContaining(['user->lead:user', 'lead->helper:consultation', 'helper->lead:response', 'lead->user:response']),
    );
    // The helper's own output is attributed and addressed to the lead in the shared timeline.
    const helperOut = engine.store.listTimeline(session.id).find((i) => i.actor === 'helper' && i.data.kind === 'agent_output');
    expect(helperOut?.data.kind === 'agent_output' && helperOut.data.recipient).toBe('lead');
  });

  it('delivers asynchronous delegation results to the requester automatically', async () => {
    const { engine, session } = await setup();
    const script = mockScript([
      { tool: 'delegate_task', args: { agent: 'helper', title: 'Draft the schema', instructions: 'Propose tables for users and orders' } },
      { say: 'Delegated, continuing my own work.' },
    ]);
    await engine.sessions.send(session.id, script);
    // Lead runs twice: its own turn, then a follow-up turn carrying the helper's result from its inbox.
    await waitFor(() => engine.store.listRuns(session.id).filter((r) => r.participantId === 'lead' && r.status === 'completed').length >= 2, 20_000, 'inbox delivery');
    const delegation = engine.store.listTasks(session.id).find((t) => t.kind === 'delegation')!;
    expect(delegation.status).toBe('completed');
    expect(lastOutput(engine, session.id, 'lead')).toContain('[Murmuration · updates for you]');
  });

  it('enforces the delegation depth limit', async () => {
    const { engine, session } = await setup({ helperCanDelegate: true, settings: { maxDelegationDepth: 1 } });
    const inner = mockScript([{ tool: 'ask_agent', args: { agent: 'reviewer', question: 'nested?' } }, { say: 'helper got: {{last}}' }]);
    const script = mockScript([{ tool: 'ask_agent', args: { agent: 'helper', question: inner } }, { say: 'lead got: {{last}}' }]);
    const { taskId } = await engine.sessions.send(session.id, script);
    await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 20_000, 'lead turn');
    expect(lastOutput(engine, session.id, 'helper')).toContain('Delegation depth limit reached');
    expect(engine.store.listTasks(session.id).filter((t) => t.kind === 'consultation')).toHaveLength(1);
  });

  it('rejects synchronous requests that would deadlock (wait-for cycle)', async () => {
    const { engine, session } = await setup({ helperCanDelegate: true });
    const inner = mockScript([{ tool: 'ask_agent', args: { agent: 'lead', question: 'Can you clarify?' } }, { say: 'helper got: {{last}}' }]);
    const script = mockScript([{ tool: 'ask_agent', args: { agent: 'helper', question: inner } }, { say: 'done' }]);
    const { taskId } = await engine.sessions.send(session.id, script);
    await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 20_000, 'lead turn');
    expect(lastOutput(engine, session.id, 'helper')).toContain('would deadlock');
  });

  it('asks the user before destructive commands and blocks writes outside the project', async () => {
    const { engine, session } = await setup();
    const outside = process.platform === 'win32' ? 'C:\\Windows\\alien-should-not-exist.txt' : '/etc/alien-should-not-exist';
    const script = mockScript([
      { permission: { kind: 'command', command: 'git push origin main' } },
      { say: 'push: {{last}}' },
      { write: { path: outside, content: 'x' } },
      { say: 'outside write: {{last}}' },
    ]);
    const { taskId } = await engine.sessions.send(session.id, script);
    const approval = await waitFor(() => engine.store.listApprovals(session.id, 'pending')[0], 10_000, 'approval');
    expect(approval.risk).toBe('high');
    expect(approval.options).not.toContain('allow_session');
    await waitFor(() => engine.store.getSession(session.id)!.status === 'waiting_approval', 5_000, 'waiting_approval status');
    engine.permissions.respond(approval.id, 'deny');
    await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 10_000, 'turn');
    const text = engine.store
      .listTimeline(session.id)
      .filter((i) => i.data.kind === 'agent_output')
      .map((i) => (i.data.kind === 'agent_output' ? i.data.text : ''))
      .join('\n');
    expect(text).toContain('push: denied');
    expect(text).toContain('outside write: denied');
    expect(existsSync(outside)).toBe(false);
    const audit = engine.store.listAudit(50).map((a) => a.action);
    expect(audit).toEqual(expect.arrayContaining(['approval.denied', 'permission.policy_deny']));
  });

  it('cancels a task tree', async () => {
    const { engine, session } = await setup();
    const slowHelper = mockScript([{ sleep: 20_000 }, { say: 'too late' }]);
    const script = mockScript([{ tool: 'delegate_task', args: { agent: 'helper', title: 'Slow job', instructions: slowHelper } }, { say: 'delegated' }]);
    await engine.sessions.send(session.id, script);
    const delegation = await waitFor(() => engine.store.listTasks(session.id).find((t) => t.kind === 'delegation' && t.status === 'running'), 10_000, 'running delegation');
    await engine.collab.cancelTask(delegation.rootTaskId, 'user changed their mind', 'user');
    await waitFor(() => engine.store.getTask(delegation.id)?.status === 'cancelled', 10_000, 'cancelled');
    await waitFor(() => engine.runtime.activeRunList(session.id).length === 0, 10_000, 'runs stopped');
  });

  it('authenticates /mcp and /ui endpoints', async () => {
    const { engine } = await setup();
    const base = `http://127.0.0.1:${engine.port}`;
    const noAuth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(noAuth.status).toBe(401);
    const forged = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${'f'.repeat(64)}` }, body: '{}' });
    expect(forged.status).toBe(401);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);

    const rpc = (token: string) =>
      new Promise<unknown>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${engine.port}/ui`, ['alien-ui', token]);
        ws.on('open', () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'app.info' })));
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as { id?: number; result?: unknown };
          if (msg.id === 1) {
            ws.close();
            resolve(msg.result);
          }
        });
        ws.on('error', reject);
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      });
    const info = (await rpc(engine.uiToken)) as { version: string; mcpUrl: string };
    expect(info.mcpUrl).toContain('/mcp');
    await expect(rpc('0'.repeat(64))).rejects.toThrow(/401/);
  });

  it('runs delegated write work in an isolated worktree and merges only after approval', async () => {
    const { engine, session, project } = await setup();
    const workerScript = mockScript([{ write: { path: 'feature.txt', content: 'feature by helper\n' } }, { say: 'Added feature.txt <SUMMARY>Added feature.txt</SUMMARY>' }]);
    const script = mockScript([
      { tool: 'delegate_task', args: { agent: 'helper', title: 'Add feature file', instructions: workerScript, write_access: true, wait: true } },
      { tool: 'merge_task_changes', args: { task_id: '{{task_id}}' } },
      { say: 'merge result: {{last}}' },
    ]);
    const { taskId } = await engine.sessions.send(session.id, script);
    const approval = await waitFor(() => engine.store.listApprovals(session.id, 'pending').find((a) => a.kind === 'merge'), 20_000, 'merge approval');
    expect(existsSync(join(project.path, 'feature.txt'))).toBe(false);
    engine.permissions.respond(approval.id, 'allow_once');
    await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 20_000, 'lead turn');
    expect(lastOutput(engine, session.id, 'lead')).toContain('merge result: Merged');
    // git may convert line endings on checkout (core.autocrlf), which is the user's configured behavior.
    expect(readFileSync(join(project.path, 'feature.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('feature by helper\n');
    const log = execFileSync('git', ['log', '--format=%B', '-n', '3'], { cwd: project.path }).toString();
    expect(log).toContain('Murmuration-Agent: helper');
    const wt = engine.store.listWorktrees(project.id)[0]!;
    expect(wt.status).toBe('merged');
    expect(engine.store.listTimeline(session.id).some((i) => i.kind === 'diff')).toBe(true);
  });
});

describe('engine: recovery after restart', () => {
  let root: string;
  beforeAll(() => {
    root = tempDir('recovery');
    roots.push(root);
  });

  it('marks in-flight work interrupted and resumes with the same native session', async () => {
    const dataDir = join(root, 'data');
    const projectDir = join(root, 'proj');
    initRepo(projectDir);
    let engine = await startTestEngine(dataDir);
    const project = await engine.projects.add(projectDir);
    const { session } = await engine.sessions.create({ projectId: project.id, mode: 'single', participants: [{ providerId: 'mock', id: 'solo', role: 'lead' }] });
    const first = await engine.sessions.send(session.id, 'First request');
    await waitFor(() => engine.store.getTask(first.taskId!)?.status === 'completed', 10_000, 'first turn');
    const nativeId = engine.store.listRuns(session.id)[0]!.nativeSessionId;
    expect(nativeId).toMatch(/^mock-/);
    // Simulate a crash in the middle of a turn: work recorded as in flight, then the process goes away.
    engine.store.upsertTask({ ...engine.store.getTask(first.taskId!)!, id: newId('task'), status: 'running', title: 'Long refactor', instructions: 'Refactor everything', completedAt: undefined, createdAt: nowIso() });
    engine.store.upsertRun({ id: newId('run'), sessionId: session.id, participantId: 'solo', providerId: 'mock', cwd: projectDir, status: 'running', startedAt: nowIso(), nativeSessionId: nativeId });
    await engine.stop();

    engine = await startTestEngine(dataDir);
    engines.push(engine);
    expect(engine.store.getSession(session.id)!.status).toBe('interrupted');
    expect(engine.store.listRuns(session.id).some((r) => r.status === 'interrupted')).toBe(true);
    expect(engine.store.listTimeline(session.id).length).toBeGreaterThan(2);

    await engine.sessions.resume(session.id);
    await waitFor(() => engine.store.listRuns(session.id).filter((r) => r.status === 'completed').length >= 2, 10_000, 'resumed turn');
    const resumed = engine.store.listRuns(session.id).filter((r) => r.status === 'completed').pop()!;
    expect(resumed.nativeSessionId).toBe(nativeId);
    expect(lastOutput(engine, session.id, 'solo')).toContain('The workstation restarted');
  });
});

describe('engine: image attachments', () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  it('stores validated images per session and sends them with the user turn', async () => {
    const { engine, session } = await setup();
    const art = (await engine.rpc('attachments.add', { sessionId: session.id, name: 'screen.png', mimeType: 'image/png', data: PNG })) as { id: string; uri: string; bytes: number };
    expect(art.id).toMatch(/^att_/);
    expect(existsSync(art.uri)).toBe(true);
    // A file that is not really the declared type is refused.
    await expect(engine.rpc('attachments.add', { sessionId: session.id, name: 'fake.png', mimeType: 'image/png', data: Buffer.from('not an image').toString('base64') })).rejects.toThrow(/not a valid PNG/);
    const read = (await engine.rpc('attachments.read', { sessionId: session.id, artifactId: art.id })) as { dataUrl: string };
    expect(read.dataUrl.startsWith('data:image/png;base64,')).toBe(true);

    const { taskId, messageId } = (await engine.rpc('sessions.send', { sessionId: session.id, content: 'What does this screenshot show?', images: [art.id] })) as { taskId: string; messageId: string };
    await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 15_000, 'turn');
    expect(lastOutput(engine, session.id, 'lead')).toContain('(received 1 image(s): image/png)');
    expect(engine.store.getMessage(messageId)!.artifacts.map((a) => a.kind)).toEqual(['image']);
  });
});

describe('engine: export and usage insights', () => {
  it('exports a redacted transcript and aggregates usage per provider', async () => {
    const { engine, session } = await setup();
    const secret = 'sk-ant-api03-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
    const { taskId } = await engine.sessions.send(session.id, `Rotate the key ${secret} please <b>now</b>`);
    await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 15_000, 'turn');

    const md = (await engine.rpc('sessions.export', { sessionId: session.id, format: 'markdown' })) as { fileName: string; content: string };
    expect(md.fileName).toMatch(/\.md$/);
    expect(md.content).toContain('Participants: Mock Agent · lead (lead, primary)');
    expect(md.content).toContain('### You → Mock Agent · lead');
    expect(md.content).not.toContain(secret);
    expect(md.content).toMatch(/\[REDACTED/);

    const html = (await engine.rpc('sessions.export', { sessionId: session.id, format: 'html' })) as { content: string };
    expect(html.content.startsWith('<!doctype html>')).toBe(true);
    expect(html.content).toContain('&lt;b&gt;now&lt;/b&gt;'); // user text is escaped, never rendered as HTML
    expect(html.content).not.toContain(secret);

    const usage = (await engine.rpc('stats.usage', { days: 7 })) as { byProvider: Record<string, { turns: number }>; byDay: unknown[]; topSessions: { sessionId: string }[] };
    expect(usage.byProvider.mock!.turns).toBeGreaterThanOrEqual(1);
    expect(usage.byDay).toHaveLength(7);
    expect(usage.topSessions[0]!.sessionId).toBe(session.id);
  });
});
