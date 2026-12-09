import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../src/engine.js';
import { installStdioBridge, stdioBridgeSpec } from '../src/mcp/stdio-bridge.js';
import { cleanup, initRepo, startTestEngine, tempDir } from './helpers.js';

const roots: string[] = [];
const engines: Engine[] = [];
afterAll(() => roots.forEach(cleanup));
afterEach(async () => {
  while (engines.length) await engines.pop()!.stop();
});

/** Drives the bridge like a stdio MCP client would. */
function startBridge(script: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map<number, (msg: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line) as { id?: number };
    if (typeof msg.id === 'number') waiting.get(msg.id)?.(msg as Record<string, unknown>);
  });
  let next = 1;
  const request = (method: string, params: unknown = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000);
      waiting.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const notify = (method: string) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  return { child, request, notify };
}

describe('MCP stdio bridge', () => {
  it('lets a stdio-only MCP client use the engine tools with its bearer token', async () => {
    const root = tempDir('bridge');
    roots.push(root);
    const engine = await startTestEngine(join(root, 'data'));
    engines.push(engine);
    const projectDir = join(root, 'bridge project');
    initRepo(projectDir);
    const project = await engine.projects.add(projectDir);
    const { session } = await engine.sessions.create({ projectId: project.id, mode: 'single', participants: [{ providerId: 'mock', id: 'lead', role: 'lead' }] });
    const token = engine.tokens.issue({ sessionId: session.id, participantId: 'lead', workspaceKey: project.path });
    const script = installStdioBridge(join(root, 'bridge'));
    const spec = stdioBridgeSpec(script, { url: engine.server.mcpUrl!, token });
    expect(spec.args).toEqual([script]);
    expect(JSON.stringify(spec.args)).not.toContain(token); // credentials only in the environment

    const bridge = startBridge(script, spec.env);
    try {
      const init = await bridge.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1' } });
      expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('murmur');
      bridge.notify('notifications/initialized');
      const list = await bridge.request('tools/list');
      const names = (list.result as { tools: { name: string }[] }).tools.map((t) => t.name).sort();
      // Single-agent session: only memory and the tool registry are offered.
      expect(names).toEqual(['list_tools', 'memory_get', 'memory_search', 'memory_write', 'run_tool', 'session_digest']);
      const call = await bridge.request('tools/call', { name: 'run_tool', arguments: { tool_id: 'builtin:git_log', args: { limit: 1 } } });
      const text = (call.result as { content: { text: string }[] }).content[0]!.text;
      expect(text).toContain('initial');
    } finally {
      bridge.child.stdin.end();
      bridge.child.kill();
    }

    // A wrong token is refused by the engine and reported as a JSON-RPC error, not a crash.
    const bad = startBridge(script, { ...spec.env, ALIEN_MCP_TOKEN: 'not-a-token' });
    try {
      const res = await bad.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      expect((res.error as { message: string }).message).toMatch(/HTTP 401/);
    } finally {
      bad.child.stdin.end();
      bad.child.kill();
    }
  });
});
