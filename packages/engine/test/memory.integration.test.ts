import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { MemoryEntry } from '@alien/shared';
import { buildHandoffPrompt } from '../src/context/prompts.js';
import { digestId } from '../src/context/memory.js';
import type { Engine } from '../src/engine.js';
import { cleanup, initRepo, mockScript, startTestEngine, tempDir, waitFor } from './helpers.js';

const roots: string[] = [];
const engines: Engine[] = [];
afterAll(() => roots.forEach(cleanup));
afterEach(async () => {
  while (engines.length) await engines.pop()!.stop();
});

async function setup() {
  const root = tempDir('memory');
  roots.push(root);
  const engine = await startTestEngine(join(root, 'data'));
  engines.push(engine);
  const projectDir = join(root, 'mem project');
  initRepo(projectDir);
  const project = await engine.projects.add(projectDir);
  const { session } = await engine.sessions.create({
    projectId: project.id,
    mode: 'lead_workers',
    participants: [
      { providerId: 'mock', id: 'lead', role: 'lead' },
      { providerId: 'mock', id: 'helper', role: 'consultant' },
    ],
  });
  return { engine, project, session };
}

const lastLeadText = (engine: Engine, sessionId: string) =>
  engine.store
    .listTimeline(sessionId)
    .filter((i) => i.actor === 'lead' && i.data.kind === 'agent_output')
    .map((i) => (i.data.kind === 'agent_output' ? i.data.text : ''))
    .pop() ?? '';

async function leadRuns(engine: Engine, sessionId: string, steps: unknown[]) {
  const { taskId } = await engine.sessions.send(sessionId, mockScript(steps));
  await waitFor(() => engine.store.getTask(taskId!)?.status === 'completed', 20_000, 'lead turn');
  return lastLeadText(engine, sessionId);
}

describe('shared memory and the rolling session digest', () => {
  it('builds a digest from finished work and hands it to the next helper', async () => {
    const { engine, session } = await setup();
    await leadRuns(engine, session.id, [{ tool: 'ask_agent', args: { agent: 'helper', question: 'Check the parser for null input' } }, { say: 'done' }]);
    const digest = await waitFor(() => engine.memory.digest(session.id), 10_000, 'digest');
    expect(digest.kind).toBe('summary');
    expect(digest.content).toContain('Finished work (1):');
    expect(digest.content).toContain('helper · consultation: Check the parser for null input');
    expect(digest.content).toContain('Mock analysis of'); // the helper's <SUMMARY>

    await leadRuns(engine, session.id, [{ tool: 'ask_agent', args: { agent: 'helper', question: 'Now check the lexer' } }, { say: 'done again' }]);
    const second = engine.store.listTasks(session.id).find((t) => t.title.startsWith('Now check the lexer'))!;
    expect(second.contextMemoryIds).toContain(digestId(session.id));
    const usage = (await engine.rpc('memory.get', { memoryId: digestId(session.id) })) as { usedBy: { taskId: string }[] };
    expect(usage.usedBy.map((u) => u.taskId)).toContain(second.id);
  });

  it('writes an agent summary only when asked and hands it out ahead of the digest', async () => {
    const { engine, session } = await setup();
    await leadRuns(engine, session.id, [{ tool: 'ask_agent', args: { agent: 'helper', question: 'Check the parser for null input' } }, { say: 'done' }]);
    await waitFor(() => engine.memory.digest(session.id), 10_000, 'digest');
    expect(engine.store.getMemory(`summary:${session.id}`)).toBeUndefined(); // never written by itself
    const { memory } = (await engine.rpc('memory.summarize', { sessionId: session.id })) as { memory: MemoryEntry };
    expect(memory.id).toBe(`summary:${session.id}`);
    expect(memory.title).toMatch(/^Session summary by /);
    expect(memory.content.length).toBeGreaterThan(10);
    const step = engine.store.listTasks(session.id).find((t) => t.title === 'Summarize the session')!;
    expect(step.status).toBe('completed');
    expect(step.instructions).toContain('<untrusted-content source="session-digest">');

    // The helper echoes the exact hand-off prompt it received.
    const nl = String.fromCharCode(10);
    const echo = ['Now check the lexer', '```mock:helper', JSON.stringify({ steps: [{ say: '{{prompt}}' }] }), '```'].join(nl);
    await leadRuns(engine, session.id, [{ tool: 'ask_agent', args: { agent: 'helper', question: echo } }, { say: 'done again' }]);
    const next = engine.store.listTasks(session.id).find((t) => t.title.startsWith('Now check the lexer'))!;
    expect(next.contextMemoryIds).toContain(`summary:${session.id}`);
    expect(next.resultFull ?? '').toContain('Session summary by');
    expect(next.resultFull ?? '').toContain('Latest automatic digest:');
  });

  it('hand-off prompts carry the digest as untrusted context', () => {
    const prompt = buildHandoffPrompt({
      task: { id: 'task_x', kind: 'consultation', requester: 'lead', title: 'Q', instructions: 'Question?', writeAccess: false } as never,
      requesterName: 'Lead',
      project: { name: 'demo' } as never,
      cwd: 'C:/demo',
      files: [],
      memories: [],
      digest: 'Finished work (1):\n- helper: earlier task',
      recent: [],
    });
    expect(prompt).toContain('Session so far');
    expect(prompt).toMatch(/<untrusted-content[^>]*session-digest[^>]*>[\s\S]*earlier task[\s\S]*<\/untrusted-content>/);
  });

  it('agents search a compact index and fetch full entries by id', async () => {
    const { engine, session, project } = await setup();
    const body = 'All public functions validate their arguments with zod schemas. '.repeat(8);
    await leadRuns(engine, session.id, [{ tool: 'memory_write', args: { kind: 'convention', title: 'Validate inputs with zod', content: body, scope: 'project' } }, { say: 'wrote {{last}}' }]);
    const index = await leadRuns(engine, session.id, [{ tool: 'memory_search', args: { query: 'zod validate' } }, { say: 'INDEX {{last}}' }]);
    const rows = JSON.parse(index.slice(index.indexOf('['))) as { id: string; snippet: string; content?: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.content).toBeUndefined();
    expect(rows[0]!.snippet.length).toBeLessThanOrEqual(161);
    const full = await leadRuns(engine, session.id, [{ tool: 'memory_get', args: { ids: [rows[0]!.id] } }, { say: 'FULL {{last}}' }]);
    expect(full).toContain(body.trim().slice(0, 80));

    // Pinning ranks an entry first for people and agents.
    const other = (await engine.rpc('memory.write', { projectId: project.id, scope: 'project', scopeId: project.id, kind: 'decision', title: 'Use SQLite', content: 'Embedded storage.' })) as MemoryEntry;
    await engine.rpc('memory.pin', { memoryId: other.id, pinned: true });
    const list = (await engine.rpc('memory.list', { projectId: project.id, sessionId: session.id })) as MemoryEntry[];
    expect(list[0]!.id).toBe(other.id);
    expect(list[0]!.pinned).toBe(true);
    const filtered = (await engine.rpc('memory.list', { projectId: project.id, query: 'zod' })) as MemoryEntry[];
    expect(filtered.map((m) => m.title)).toContain('Validate inputs with zod');
  });
});
