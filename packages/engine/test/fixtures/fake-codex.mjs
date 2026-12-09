// Protocol-faithful fake of `codex app-server` (JSON-RPC over stdio without the "jsonrpc" field).
// Shapes mirror codex-cli 0.174.0 as observed in live probes. No network, no tokens.
import { readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 9.9.9\n');
  process.exit(0);
}
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
let nextServerId = 1000;
const pending = new Map();
let extraSkills = [];
let threadId;
let turnSeq = 0;
let activeTurn;

function serverRequest(method, params) {
  const id = nextServerId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    out({ id, method, params });
  });
}
const notify = (method, params) => out({ method, params });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTurn(turnId, text) {
  notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
  const msgId = `msg_${turnId}`;
  if (text.includes('RUN')) {
    const itemId = `exec_${turnId}`;
    notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: itemId, command: 'npm test', cwd: process.cwd(), status: 'inProgress' } });
    const res = await serverRequest('item/commandExecution/requestApproval', { threadId, turnId, itemId, command: 'npm test', cwd: process.cwd(), reason: 'Run the tests?' });
    const approved = res?.decision === 'accept' || res?.decision === 'acceptForSession';
    notify('item/completed', { threadId, turnId, item: { type: 'commandExecution', id: itemId, command: 'npm test', status: approved ? 'completed' : 'declined', aggregatedOutput: approved ? 'tests passed' : '', exitCode: approved ? 0 : null } });
  }
  if (text.includes('ELICIT')) {
    const itemId = `mcp_${turnId}`;
    const serverName = text.includes('FOREIGN') ? 'someone-else' : 'murmur';
    notify('item/started', { threadId, turnId, item: { type: 'mcpToolCall', id: itemId, server: serverName, tool: 'ask_agent', status: 'inProgress', arguments: { agent: 'claude' } } });
    const res = await serverRequest('mcpServer/elicitation/request', {
      threadId,
      turnId,
      serverName,
      mode: 'form',
      message: `Allow the ${serverName} MCP server to run tool "ask_agent"?`,
      requestedSchema: { type: 'object', properties: { decision: { type: 'string', enum: ['deny', 'approve', 'approve_for_session'] } }, required: ['decision'] },
      _meta: null,
    });
    const ok = res?.action === 'accept' && res?.content?.decision === 'approve';
    notify('item/completed', { threadId, turnId, item: { type: 'mcpToolCall', id: itemId, server: serverName, tool: 'ask_agent', status: ok ? 'completed' : 'failed', arguments: {}, result: ok ? { content: [{ type: 'text', text: 'tool ran' }] } : null, error: ok ? null : { message: 'user rejected MCP tool call' } } });
  }
  const reply = `Echo from fake Codex: ${(text.split(/\r?\n/).find((l) => l.trim()) ?? '').slice(0, 80)}${extraSkills.length ? ` [skills: ${extraSkills.join(',')}]` : ''}`;
  notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: msgId, text: '', phase: 'final_answer' } });
  for (const chunk of reply.match(/.{1,10}/g) ?? [reply]) {
    if (activeTurn?.interrupted) break;
    notify('item/agentMessage/delta', { threadId, turnId, itemId: msgId, delta: chunk });
    if (text.includes('SLOW')) await sleep(300);
  }
  if (activeTurn?.interrupted) {
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted', items: [] } });
    activeTurn = undefined;
    return;
  }
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: msgId, text: reply, phase: 'final_answer' } });
  notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, outputTokens: 10, reasoningOutputTokens: 0 }, last: {}, modelContextWindow: 400000 } });
  notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1796733568 }, secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 1797068131 }, planType: 'plus' } });
  notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed', items: [] } });
  activeTurn = undefined;
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id !== undefined && !msg.method) {
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg.result);
    }
    return;
  }
  const { id, method, params } = msg;
  const reply = (result) => out({ id, result });
  switch (method) {
    case 'initialize':
      return reply({ userAgent: 'fake-codex/9.9.9', codexHome: 'C:\\fake', platformFamily: 'windows', platformOs: 'windows' });
    case 'initialized':
      return;
    case 'account/read':
      return reply(process.env.FAKE_CODEX_LOGGED_OUT === '1' ? { account: null, requiresOpenaiAuth: true } : { account: { type: 'chatgpt', email: 'someone@example.com', planType: 'plus' }, requiresOpenaiAuth: true });
    case 'account/rateLimits/read':
      return reply({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1796733568 }, secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: 1797068131 }, planType: 'plus' } });
    case 'model/list':
      return reply({ data: [{ id: 'gpt-fake', displayName: 'GPT Fake', description: 'fake', isDefault: true, hidden: false }] });
    case 'skills/extraRoots/set': {
      // Like the real app-server: the roots apply to this process only. The fake lists skills by folder name.
      extraSkills = params.extraRoots.flatMap((r) => readdirSync(r));
      return reply({});
    }
    case 'thread/start':
      threadId = 'thr_fake_1';
      reply({ thread: { id: threadId } });
      return notify('thread/started', { thread: { id: threadId } });
    case 'thread/resume':
      threadId = params.threadId;
      return reply({ thread: { id: threadId } });
    case 'turn/start': {
      const turnId = `turn_${++turnSeq}`;
      const images = params.input.filter((i) => i.type === 'localImage' && i.path);
      const body = params.input.map((i) => i.text ?? '').join('');
      const text = images.length ? `[saw ${images.length} local image(s): ${images.map((i) => i.path.split(/[\\/]/).pop()).join(',')}] ${body}` : body;
      activeTurn = { id: turnId, interrupted: false };
      reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
      void runTurn(turnId, text);
      return;
    }
    case 'turn/interrupt':
      if (activeTurn) activeTurn.interrupted = true;
      return reply({});
    case 'turn/steer':
      return reply({});
    default:
      return out({ id, error: { code: -32601, message: `fake codex: ${method} not implemented` } });
  }
});
rl.on('close', () => setTimeout(() => process.exit(0), 50));
