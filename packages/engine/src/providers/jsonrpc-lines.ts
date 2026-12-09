/**
 * Minimal bidirectional JSON-RPC peer over newline-delimited JSON. Used for the Codex app-server, which omits the
 * `jsonrpc` field on the wire. Requests from the remote side are answered through `onRequest`.
 */
export type RpcId = number | string;

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

export class RemoteRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message}`);
    this.name = 'RemoteRpcError';
  }
}

export class LineRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<RpcId, Pending>();
  private closed = false;

  constructor(
    private readonly writeLine: (line: string) => void,
    private readonly handlers: {
      onRequest: (method: string, params: unknown) => Promise<unknown>;
      onNotification: (method: string, params: unknown) => void;
    },
    private readonly includeJsonrpcField = false,
  ) {}

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`Connection closed (${method})`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = { method, resolve: resolve as (v: unknown) => void, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method} timed out after ${timeoutMs} ms`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.send(params === undefined ? { method } : { method, params });
  }

  /** Feed one parsed message from the remote side. */
  handleMessage(msg: Record<string, unknown>): void {
    const id = msg.id as RpcId | undefined;
    const method = typeof msg.method === 'string' ? msg.method : undefined;
    if (id !== undefined && method) {
      void this.answer(id, method, msg.params);
      return;
    }
    if (id !== undefined && ('result' in msg || 'error' in msg)) {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error && typeof msg.error === 'object') {
        const e = msg.error as { code?: number; message?: string; data?: unknown };
        entry.reject(new RemoteRpcError(entry.method, e.code, e.message ?? 'error', e.data));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (method) this.handlers.onNotification(method, msg.params);
  }

  private async answer(id: RpcId, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params);
      this.send({ id, result: result ?? {} });
    } catch (err) {
      const e = err as { code?: number; message?: string };
      this.send({ id, error: { code: typeof e.code === 'number' ? e.code : -32603, message: e.message ?? 'error' } });
    }
  }

  private send(obj: Record<string, unknown>): void {
    const payload = this.includeJsonrpcField ? { jsonrpc: '2.0', ...obj } : obj;
    this.writeLine(JSON.stringify(payload));
  }

  close(reason = 'Connection closed'): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }
}
