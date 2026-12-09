// A real ACP agent (built on the official ACP TypeScript SDK) used to test the generic ACP driver end to end.
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream } from '@agentclientprotocol/sdk';

const cancelled = new Set();
let sessionCounter = 0;

const app = agent({ name: 'mock-acp-agent' })
  .onRequest('initialize', () => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, auth: { status: {} } },
    agentInfo: { name: 'mock-acp-agent', title: 'Mock ACP Agent', version: '1.0.0' },
    authMethods: [],
  }))
  .onRequest('auth/status', () => ({ state: 'authenticated' }))
  .onRequest('session/new', ({ params }) => ({
    sessionId: `acp-sess-${++sessionCounter}`,
    configOptions: [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'Model One' }, { value: 'm2', name: 'Model Two' }] },
    ],
    _meta: { cwd: params.cwd, mcpServers: params.mcpServers?.length ?? 0 },
  }))
  .onRequest('session/load', () => ({}))
  .onRequest('session/set_config_option', () => ({ configOptions: [] }))
  .onNotification('session/cancel', ({ params }) => {
    cancelled.add(params.sessionId);
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const sessionId = params.sessionId;
    cancelled.delete(sessionId);
    const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking…' } } });
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } } });
    if (text.includes('PERM')) {
      await client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Run ls', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } } });
      const res = await client.request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc1', title: 'Run ls', kind: 'execute', rawInput: { command: 'ls' } },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const allowed = res.outcome.outcome === 'selected' && res.outcome.optionId === 'allow';
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: allowed ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: allowed ? 'file-a\nfile-b' : 'rejected' } }] },
      });
    }
    if (text.includes('SLOW')) {
      for (let i = 0; i < 40 && !cancelled.has(sessionId); i++) await new Promise((r) => setTimeout(r, 100));
      if (cancelled.has(sessionId)) return { stopReason: 'cancelled' };
    }
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `from mock ACP: ${text.split('\n')[0].slice(0, 60)}` } } });
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'usage_update', used: 1234, size: 100000 } });
    return { stopReason: 'end_turn' };
  });

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
