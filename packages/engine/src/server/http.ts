import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { RpcError, RPC_ERRORS, type EngineEvent, type RpcRequest, type RpcResponse } from '@alien/shared';
import { createMcpHttpHandler } from '../mcp/server.js';
import type { Engine } from '../engine.js';

export interface ServerOptions {
  host: string;
  port: number;
  uiToken: string;
  allowedOrigins: string[];
}

const MAX_BODY = 8 * 1024 * 1024;
const UI_PROTOCOL = 'alien-ui';

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Loopback HTTP server: `/ui` (WebSocket JSON-RPC for the desktop UI), `/mcp` (agents) and `/healthz`.
 */
export class EngineServer {
  private http?: Server;
  private wss?: WebSocketServer;
  private actualPort = 0;
  private readonly clients = new Set<WebSocket>();

  constructor(
    private readonly engine: Engine,
    private readonly options: ServerOptions,
  ) {}

  get port(): number {
    return this.actualPort;
  }

  get mcpUrl(): string | undefined {
    return this.actualPort ? `http://127.0.0.1:${this.actualPort}/mcp` : undefined;
  }

  private hostAllowed(req: IncomingMessage): boolean {
    const host = (req.headers.host ?? '').toLowerCase();
    return host === `127.0.0.1:${this.actualPort}` || host === `localhost:${this.actualPort}`;
  }

  private originAllowed(origin: string | undefined): boolean {
    if (!origin || origin === 'null' || origin.startsWith('file://') || origin.startsWith('app://')) return true;
    if (this.options.allowedOrigins.includes(origin)) return true;
    try {
      const u = new URL(origin);
      return (u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    } catch {
      return false;
    }
  }

  async start(): Promise<void> {
    const mcpHandler = createMcpHttpHandler({
      store: this.engine.store,
      bus: this.engine.bus,
      tokens: this.engine.tokens,
      collab: this.engine.collab,
      runtime: this.engine.runtime,
      providers: this.engine.providers,
      log: this.engine.logs.logger('mcp'),
      tools: () => this.engine.toolBridge,
    });
    this.http = createServer((req, res) => void this.onRequest(req, res, mcpHandler));
    // Agent tool calls (ask_agent, wait_for_task) can legitimately take many minutes.
    this.http.requestTimeout = 0;
    this.http.headersTimeout = 60_000;
    this.http.keepAliveTimeout = 65_000;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 16 * 1024 * 1024,
      handleProtocols: (protocols) => (protocols.has(UI_PROTOCOL) ? UI_PROTOCOL : false),
    });
    this.http.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const protocols = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim());
      const token = protocols.find((p) => p !== UI_PROTOCOL) ?? '';
      if (url.pathname !== '/ui' || !this.hostAllowed(req) || !this.originAllowed(req.headers.origin) || !safeEqual(token, this.options.uiToken)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    });
    await new Promise<void>((resolve, reject) => {
      this.http!.once('error', reject);
      this.http!.listen(this.options.port, this.options.host, () => {
        this.actualPort = (this.http!.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse, mcpHandler: ReturnType<typeof createMcpHttpHandler>): Promise<void> {
    try {
      if (!this.hostAllowed(req)) {
        res.writeHead(421, { 'Content-Type': 'text/plain' });
        res.end('Misdirected request');
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: this.engine.appInfo().version }));
        return;
      }
      if (url.pathname === '/mcp') {
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        await mcpHandler(req, res, body);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    } catch (err) {
      this.engine.log.warn('http request failed', { err: (err as Error).message, url: req.url });
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      } else {
        res.end();
      }
    }
  }

  private onConnection(ws: WebSocket): void {
    this.clients.add(ws);
    const send = (payload: unknown) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(JSON.stringify(payload));
    };
    const unsubscribe = this.engine.bus.subscribe((event: EngineEvent) => {
      // Shed transient streaming deltas when a client is badly backed up; persisted items still arrive.
      if (event.type === 'timeline.delta' && ws.bufferedAmount > 8 * 1024 * 1024) return;
      send({ jsonrpc: '2.0', method: 'event', params: event });
    });
    ws.on('message', (raw) => {
      let req: RpcRequest;
      try {
        req = JSON.parse(raw.toString()) as RpcRequest;
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: RPC_ERRORS.parse, message: 'Parse error' } });
        return;
      }
      if (!req || typeof req.method !== 'string' || req.id === undefined) {
        send({ jsonrpc: '2.0', id: req?.id ?? null, error: { code: RPC_ERRORS.invalidRequest, message: 'Invalid request' } });
        return;
      }
      this.engine
        .rpc(req.method, req.params)
        .then((result) => send({ jsonrpc: '2.0', id: req.id, result: result ?? null } satisfies RpcResponse))
        .catch((err: unknown) => {
          const e = err instanceof RpcError ? err : new RpcError(RPC_ERRORS.internal, (err as Error)?.message ?? String(err));
          if (!(err instanceof RpcError)) this.engine.log.warn('rpc failed', { method: req.method, err: (err as Error)?.message });
          send({ jsonrpc: '2.0', id: req.id, error: { code: e.code, message: e.message, data: e.data } } satisfies RpcResponse);
        });
    });
    ws.on('close', () => {
      unsubscribe();
      this.clients.delete(ws);
    });
    ws.on('error', () => undefined);
  }

  clientCount(): number {
    return this.clients.size;
  }

  async stop(): Promise<void> {
    for (const ws of this.clients) {
      try {
        ws.close(1001, 'engine stopping');
      } catch {
        /* ignore */
      }
    }
    this.wss?.close();
    await new Promise<void>((resolve) => {
      if (!this.http) return resolve();
      this.http.closeAllConnections?.();
      this.http.close(() => resolve());
    });
  }
}
