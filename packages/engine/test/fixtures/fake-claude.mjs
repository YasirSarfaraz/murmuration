// Protocol-faithful fake of `claude -p --input-format stream-json --output-format stream-json`.
// Message shapes mirror what Claude Code 2.1.339 emitted in live probes (see docs/research). No network, no tokens.
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (args[0] === '--version') {
  process.stdout.write('9.9.9 (Claude Code)\n');
  process.exit(0);
}
// Like the real CLI, CLAUDE_CONFIG_DIR selects an isolated home with its own sign-in (here: fake-login.json).
const { existsSync, readFileSync, writeFileSync: writeFile } = await import('node:fs');
const home = process.env.CLAUDE_CONFIG_DIR;
if (args[0] === 'auth' && args[1] === 'status') {
  if (home) {
    const file = `${home}/fake-login.json`;
    const login = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
    out(login ? { loggedIn: true, authMethod: 'claude.ai', subscriptionType: login.plan, email: login.email } : { loggedIn: false, authMethod: 'none' });
  } else {
    out({ loggedIn: process.env.FAKE_CLAUDE_LOGGED_OUT !== '1', authMethod: 'claude.ai', subscriptionType: 'pro', email: 'someone@example.com', loginExpiresAt: '2099-01-01T00:00:00.000Z' });
  }
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login') {
  // Stands in for the vendor's interactive sign-in: records a login in whichever home is active.
  process.stdout.write(`fake sign-in for home ${home ?? '(default)'}\r\n`);
  if (home) writeFile(`${home}/fake-login.json`, JSON.stringify({ email: 'second@example.com', plan: 'max' }));
  process.exit(0);
}

const sessionId = valueAfter('--session-id') ?? valueAfter('--resume') ?? 'fake-session';
const model = valueAfter('--model') ?? 'fake-model';
let turn = 0;
let interrupted = false;
const pendingPermissions = new Map();
let permSeq = 0;
let chain = Promise.resolve();

if (process.env.FAKE_CLAUDE_ARGS_FILE) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(process.env.FAKE_CLAUDE_ARGS_FILE, JSON.stringify(args));
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'default', displayName: 'Default' }, { value: 'fake-model', displayName: 'Fake model' }], claude_code_version: '9.9.9' } } });
    return;
  }
  if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
    interrupted = true;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type === 'control_response') {
    const id = msg.response?.request_id;
    const resolve = pendingPermissions.get(id);
    if (resolve) {
      pendingPermissions.delete(id);
      resolve(msg.response.response);
    }
    return;
  }
  if (msg.type === 'user') {
    const content = msg.message?.content;
    // Like the API: content is a string, or text + base64 image blocks. Report the images on the first line.
    const images = Array.isArray(content) ? content.filter((b) => b.type === 'image' && b.source?.type === 'base64' && b.source.data) : [];
    const body = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b.type === 'text').map((b) => b.text).join('') : JSON.stringify(content);
    const text = images.length ? `[saw ${images.length} image(s): ${images.map((i) => i.source.media_type).join(',')}] ${body}` : body;
    chain = chain.then(() => handleTurn(text));
  }
});
rl.on('close', () => setTimeout(() => process.exit(0), 50));

function requestPermission(toolName, input) {
  const requestId = `perm_${++permSeq}`;
  return new Promise((resolve) => {
    pendingPermissions.set(requestId, resolve);
    out({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: toolName, input, permission_suggestions: [], tool_use_id: `toolu_${permSeq}` } });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function handleTurn(text) {
  turn++;
  interrupted = false;
  out({ type: 'system', subtype: 'init', session_id: sessionId, model, tools: ['Read', 'Write', 'Bash'], permissionMode: 'default', apiKeySource: 'none' });
  const msgId = `msg_${turn}`;
  out({ type: 'stream_event', event: { type: 'message_start', message: { id: msgId } }, parent_tool_use_id: null, session_id: sessionId });
  let index = 0;
  if (text.includes('WRITE')) {
    const input = { file_path: 'fake-output.txt', content: 'hi' };
    out({ type: 'assistant', message: { id: msgId, content: [{ type: 'tool_use', id: 'toolu_w1', name: 'Write', input }] }, parent_tool_use_id: null, session_id: sessionId });
    const decision = await requestPermission('Write', input);
    const allowed = decision?.behavior === 'allow';
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_w1', is_error: !allowed, content: allowed ? 'File written' : `Permission denied: ${decision?.message ?? ''}` }] }, parent_tool_use_id: null, session_id: sessionId });
    index = 1;
  }
  const first = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const reply = `Echo from fake Claude: ${first.slice(0, 80)}`;
  // Like the real CLI: a (hidden, empty) thinking block first, then the text block at the next stream index.
  out({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } }, parent_tool_use_id: null, session_id: sessionId });
  out({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: '' } }, parent_tool_use_id: null, session_id: sessionId });
  const textIndex = index + 1;
  out({ type: 'stream_event', event: { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } }, parent_tool_use_id: null, session_id: sessionId });
  const chunks = reply.match(/.{1,12}/g) ?? [reply];
  for (const chunk of chunks) {
    if (interrupted) break;
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: chunk } }, parent_tool_use_id: null, session_id: sessionId });
    if (text.includes('SLOW')) await sleep(300);
  }
  if (interrupted) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: sessionId, usage: { input_tokens: 1, output_tokens: 1 } });
    return;
  }
  // Like the real CLI: one assistant event per content block, all sharing the message id.
  out({ type: 'assistant', message: { id: msgId, content: [{ type: 'thinking', thinking: '', signature: 'sig' }] }, parent_tool_use_id: null, session_id: sessionId });
  out({ type: 'assistant', message: { id: msgId, content: [{ type: 'text', text: reply }] }, parent_tool_use_id: null, session_id: sessionId });
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1796738400, status: 'allowed' }, seven_day: { utilization: 0.5, resetsAt: 1796932800, status: 'allowed' } } }, session_id: sessionId });
  out({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: sessionId, total_cost_usd: 0.001, usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 7 }, modelUsage: { [model]: { contextWindow: 200000, maxOutputTokens: 32000 } } });
}
