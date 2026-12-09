import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * MCP stdio ⇄ Streamable HTTP bridge for agents that can only launch stdio MCP servers (some ACP agents).
 *
 * It is a dependency-free script written into the engine's run directory at startup and executed with the app's own
 * runtime (Node, or the Electron binary with ELECTRON_RUN_AS_NODE=1). The engine URL and the per-agent bearer token
 * arrive through environment variables — never on a command line. Each JSON-RPC line from stdin is POSTed to the
 * engine's /mcp endpoint; JSON or SSE responses are written back to stdout as JSON-RPC lines.
 */
export const MCP_STDIO_BRIDGE_SOURCE = String.raw`'use strict';
// Murmuration MCP stdio bridge (generated; see packages/engine/src/mcp/stdio-bridge.ts)
const url = process.env.ALIEN_MCP_URL;
const token = process.env.ALIEN_MCP_TOKEN;
if (!url || !token) {
  process.stderr.write('alien mcp bridge: ALIEN_MCP_URL and ALIEN_MCP_TOKEN are required\n');
  process.exit(2);
}
let sessionId;
let protocolVersion;
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const fail = (id, message) => { if (id !== undefined && id !== null) write({ jsonrpc: '2.0', id, error: { code: -32000, message } }); };

function deliver(m) {
  if (m && m.result && typeof m.result.protocolVersion === 'string') protocolVersion = m.result.protocolVersion;
  write(m);
}

async function forward(msg) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(msg) });
  } catch (err) {
    return fail(msg.id, 'Murmuration engine unreachable: ' + err.message);
  }
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;
  if (res.status === 202 || msg.id === undefined) {
    try { await res.arrayBuffer(); } catch {}
    return;
  }
  if (!res.ok) {
    let text = '';
    try { text = await res.text(); } catch {}
    return fail(msg.id, 'HTTP ' + res.status + ': ' + text.slice(0, 300));
  }
  const type = res.headers.get('content-type') || '';
  if (type.includes('text/event-stream')) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let cut;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
        if (data) { try { deliver(JSON.parse(data)); } catch {} }
      }
    }
  } else {
    let body;
    try { body = await res.json(); } catch { return fail(msg.id, 'Invalid response from the Murmuration engine'); }
    (Array.isArray(body) ? body : [body]).forEach(deliver);
  }
}

let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  let i;
  while ((i = pending.indexOf('\n')) >= 0) {
    const line = pending.slice(0, i).trim();
    pending = pending.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    // Requests run concurrently (a consultation can take minutes); responses are matched by id.
    forward(msg).catch((err) => fail(msg.id, String(err && err.message || err)));
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
`;

/** Writes the bridge script into `dir` and returns its path. */
export function installStdioBridge(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'alien-mcp-stdio-bridge.cjs');
  writeFileSync(file, MCP_STDIO_BRIDGE_SOURCE, 'utf8');
  return file;
}

/** How agents launch the bridge: the app's own runtime, credentials in the environment only. */
export function stdioBridgeSpec(scriptPath: string, mcp: { url: string; token: string }): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: process.execPath,
    args: [scriptPath],
    env: {
      ALIEN_MCP_URL: mcp.url,
      ALIEN_MCP_TOKEN: mcp.token,
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
  };
}
