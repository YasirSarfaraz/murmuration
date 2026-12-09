import { homedir } from 'node:os';
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { redactSecrets, truncateMiddle, type McpServerSource, type McpToolInfo } from '@alien/shared';
import type { Logger } from '../observability/logger.js';
import type { CredentialStore } from '../platform/credentials.js';
import { listenForCallback, StoredOAuthProvider } from './mcp-oauth.js';
import { buildChildEnv } from '../platform/process.js';

/**
 * Connections to user-registered MCP servers (stdio or Streamable HTTP). Secret environment and header values come
 * from Windows Credential Manager at connect time; they are never stored in the database or logs.
 */

type SecretLookup = (serverId: string, kind: 'env' | 'header', name: string) => string | undefined;

interface Pooled {
  client: Client;
  close: () => Promise<void>;
  timer?: NodeJS.Timeout;
}

const IDLE_MS = 5 * 60_000;
const CONNECT_TIMEOUT_MS = 60_000;

export const mcpSecretKey = (serverId: string, kind: 'env' | 'header', name: string) => `mcp:${serverId}:${kind}:${name}`;

export class McpServerPool {
  private readonly pool = new Map<string, Promise<Pooled>>();

  constructor(
    private readonly secrets: SecretLookup,
    private readonly log: Logger,
    /** Where OAuth registrations and tokens of remote servers are kept (Credential Manager, scoped per profile). */
    private readonly oauthStore?: CredentialStore,
  ) {}

  private headersFor(serverId: string, cfg: McpServerSource): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const name of cfg.headerNames) {
      const value = this.secrets(serverId, 'header', name);
      if (value !== undefined) headers[name] = value;
    }
    return headers;
  }

  /**
   * OAuth sign-in for a remote server: opens the server's sign-in page (through `open`), waits for the loopback
   * redirect, checks `state`, lets the SDK exchange the code (PKCE), and confirms by connecting with the new tokens.
   */
  async signIn(serverId: string, cfg: McpServerSource, open: (url: URL) => void, timeoutMs = 5 * 60_000): Promise<void> {
    if (!cfg.url || !cfg.oauth || !this.oauthStore) throw new Error('This server is not set up for OAuth sign-in.');
    await this.close(serverId);
    const callback = await listenForCallback(cfg.oauth.port);
    const provider = new StoredOAuthProvider(this.oauthStore, serverId, cfg.oauth.port, open);
    const url = new URL(cfg.url);
    const headers = this.headersFor(serverId, cfg);
    try {
      const first = new Client({ name: 'murmuration', version: '0.1.0' });
      const transport = new StreamableHTTPClientTransport(url, { authProvider: provider, requestInit: { headers } });
      try {
        await withTimeout(first.connect(transport), CONNECT_TIMEOUT_MS, 'Connecting to the MCP server');
        await first.close();
        return; // the stored tokens are still valid
      } catch (err) {
        if (!(err instanceof UnauthorizedError) && !provider.redirectRequested) throw err;
      }
      const params = await withTimeout(callback.wait, timeoutMs, 'Waiting for the sign-in in your browser');
      if (params.get('error')) throw new Error(`The server did not complete the sign-in: ${params.get('error_description') ?? params.get('error')}`);
      if (!provider.lastState || params.get('state') !== provider.lastState) throw new Error('The sign-in response did not match this request (state mismatch).');
      await transport.finishAuth(params);
      const second = new Client({ name: 'murmuration', version: '0.1.0' });
      await withTimeout(second.connect(new StreamableHTTPClientTransport(url, { authProvider: provider, requestInit: { headers } })), CONNECT_TIMEOUT_MS, 'Connecting after sign-in');
      await second.close();
    } finally {
      callback.close();
    }
  }

  private async open(serverId: string, cfg: McpServerSource): Promise<Pooled> {
    const client = new Client({ name: 'murmuration', version: '0.1.0' });
    if (cfg.transport === 'stdio') {
      if (!cfg.command) throw new Error('No command configured for this MCP server.');
      const secretEnv: Record<string, string> = {};
      for (const name of cfg.envNames) {
        const value = this.secrets(serverId, 'env', name);
        if (value !== undefined) secretEnv[name] = value;
      }
      const env = Object.fromEntries(Object.entries(await buildChildEnv(secretEnv)).filter((e): e is [string, string] => typeof e[1] === 'string'));
      const transport = new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env, cwd: homedir(), stderr: 'pipe' });
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, 'Connecting to the MCP server');
      return { client, close: () => client.close() };
    }
    if (!cfg.url) throw new Error('No URL configured for this MCP server.');
    const headers = this.headersFor(serverId, cfg);
    // OAuth servers use the stored tokens (refreshed by the SDK); they never open a browser outside an explicit sign-in.
    const provider = cfg.oauth && this.oauthStore ? new StoredOAuthProvider(this.oauthStore, serverId, cfg.oauth.port) : undefined;
    const transport = new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers }, ...(provider ? { authProvider: provider } : {}) });
    try {
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, 'Connecting to the MCP server');
    } catch (err) {
      if (err instanceof UnauthorizedError || provider?.redirectRequested) {
        throw new Error(cfg.oauth ? 'Not signed in to this MCP server (or the sign-in expired). Use Sign in on its card in Tools.' : 'The MCP server refused the request (401). Check its secret headers.');
      }
      throw err;
    }
    return { client, close: () => client.close() };
  }

  private async get(serverId: string, cfg: McpServerSource): Promise<Pooled> {
    let entry = this.pool.get(serverId);
    if (!entry) {
      entry = this.open(serverId, cfg);
      this.pool.set(serverId, entry);
      entry.catch(() => this.pool.delete(serverId));
    }
    const pooled = await entry;
    if (pooled.timer) clearTimeout(pooled.timer);
    pooled.timer = setTimeout(() => void this.close(serverId), IDLE_MS);
    pooled.timer.unref();
    return pooled;
  }

  /** Connects freshly, lists the server's tools, and disconnects (used by validation). */
  async listTools(serverId: string, cfg: McpServerSource): Promise<McpToolInfo[]> {
    await this.close(serverId);
    const pooled = await this.open(serverId, cfg);
    try {
      const res = await withTimeout(pooled.client.listTools(), CONNECT_TIMEOUT_MS, 'Listing tools');
      return res.tools.map((t) => ({ name: t.name, description: t.description?.slice(0, 1000), inputSchema: t.inputSchema }));
    } finally {
      await pooled.close().catch(() => undefined);
    }
  }

  async callTool(serverId: string, cfg: McpServerSource, name: string, args: Record<string, unknown>, timeoutMs: number): Promise<{ ok: boolean; output: string }> {
    let pooled: Pooled;
    try {
      pooled = await this.get(serverId, cfg);
    } catch (err) {
      return { ok: false, output: `Could not connect to the MCP server: ${(err as Error).message}` };
    }
    try {
      const res = await pooled.client.callTool({ name, arguments: args }, { timeout: timeoutMs });
      return { ok: !res.isError, output: formatResult(res as ToolCallResult) };
    } catch (err) {
      // A broken connection is dropped so the next call reconnects.
      await this.close(serverId);
      return { ok: false, output: `The MCP tool call failed: ${(err as Error).message}` };
    }
  }

  async close(serverId: string): Promise<void> {
    const entry = this.pool.get(serverId);
    if (!entry) return;
    this.pool.delete(serverId);
    try {
      const pooled = await entry;
      if (pooled.timer) clearTimeout(pooled.timer);
      await pooled.close();
    } catch (err) {
      this.log.debug('mcp server close failed', { serverId, err });
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.pool.keys()].map((id) => this.close(id)));
  }
}

interface ToolCallResult {
  isError?: boolean;
  content?: { type: string; text?: string; mimeType?: string; data?: string; resource?: { uri?: string; text?: string } }[];
  structuredContent?: unknown;
}

function formatResult(res: ToolCallResult): string {
  const parts: string[] = [];
  for (const c of res.content ?? []) {
    if (c.type === 'text' && c.text) parts.push(c.text);
    else if (c.type === 'image') parts.push(`[image ${c.mimeType ?? ''}, ${Math.round(((c.data?.length ?? 0) * 3) / 4)} bytes]`);
    else if (c.type === 'resource') parts.push(c.resource?.text ?? `[resource ${c.resource?.uri ?? ''}]`);
    else parts.push(`[${c.type}]`);
  }
  if (!parts.length && res.structuredContent !== undefined) parts.push(JSON.stringify(res.structuredContent, null, 2));
  return redactSecrets(truncateMiddle(parts.join('\n') || '(no output)', 20_000));
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}
