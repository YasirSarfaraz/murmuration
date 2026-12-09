import type { EngineEvent, RpcMethod, RpcParams, RpcResults } from '@alien/shared';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  method: string;
}

export class RpcCallError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

/**
 * WebSocket JSON-RPC client for the local engine. Reconnects with backoff (the engine may be restarted by the
 * desktop shell) and re-reads the connection details each time because the port/token change on restart.
 */
export class EngineClient {
  private ws?: WebSocket;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private state: ConnectionState = 'disconnected';
  private retry = 0;
  private openWaiters: (() => void)[] = [];
  private stopped = false;

  start(): void {
    void this.connect();
  }

  private setState(state: ConnectionState): void {
    this.state = state;
    for (const l of this.stateListeners) l(state);
  }

  get connectionState(): ConnectionState {
    return this.state;
  }

  onState(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onEvent(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.setState('connecting');
    let conn: { port: number; token: string };
    try {
      conn = await window.alien.connection();
    } catch {
      this.scheduleReconnect();
      return;
    }
    const ws = new WebSocket(`ws://127.0.0.1:${conn.port}/ui`, ['alien-ui', conn.token]);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.setState('connected');
      const waiters = this.openWaiters.splice(0);
      for (const w of waiters) w();
    };
    ws.onmessage = (ev) => {
      let msg: { id?: number; result?: unknown; error?: { code: number; message: string }; method?: string; params?: unknown };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new RpcCallError(msg.error.message, msg.error.code));
        else p.resolve(msg.result);
      } else if (msg.method === 'event' && msg.params) {
        for (const l of this.listeners) {
          try {
            l(msg.params as EngineEvent);
          } catch (err) {
            console.error('event listener failed', err);
          }
        }
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      for (const [, p] of this.pending) p.reject(new Error('Connection to the engine was lost'));
      this.pending.clear();
      this.setState('disconnected');
      this.scheduleReconnect();
    };
    ws.onerror = () => undefined;
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(5000, 250 * 2 ** Math.min(this.retry++, 5));
    setTimeout(() => void this.connect(), delay);
  }

  private whenOpen(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve) => this.openWaiters.push(resolve));
  }

  async call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResults[M]> {
    await this.whenOpen();
    const id = ++this.seq;
    return new Promise<RpcResults[M]>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method });
      this.ws!.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
  }
}

export const engine = new EngineClient();
export const rpc = <M extends RpcMethod>(method: M, params: RpcParams<M>) => engine.call(method, params);
