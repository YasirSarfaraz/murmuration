import { app, utilityProcess, type UtilityProcess } from 'electron';
import enginePath from '../../../../packages/engine/src/main.ts?modulePath';

export interface EngineConnection {
  port: number;
  uiToken: string;
  mcpUrl?: string;
}

type StatusListener = (status: { state: 'starting' | 'ready' | 'restarting' | 'failed'; message?: string; connection?: EngineConnection }) => void;

/**
 * Supervises the engine utility process: starts it, waits for its ready message and restarts it with backoff if it
 * crashes. Sessions survive engine restarts because all state is persisted in SQLite.
 */
export class EngineHost {
  private child?: UtilityProcess;
  private connection?: EngineConnection;
  private readyPromise?: Promise<EngineConnection>;
  private quitting = false;
  private restarts = 0;
  private readonly listeners = new Set<StatusListener>();

  onStatus(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(status: Parameters<StatusListener>[0]): void {
    for (const l of this.listeners) l(status);
  }

  current(): Promise<EngineConnection> {
    if (this.connection) return Promise.resolve(this.connection);
    return this.readyPromise ?? this.start();
  }

  start(): Promise<EngineConnection> {
    this.emit({ state: 'starting' });
    this.readyPromise = new Promise<EngineConnection>((resolve, reject) => {
      const child = utilityProcess.fork(enginePath, [], { serviceName: 'Murmuration Engine', stdio: 'pipe' });
      this.child = child;
      child.stdout?.on('data', (d: Buffer) => process.stdout.write(`[engine] ${d.toString()}`));
      child.stderr?.on('data', (d: Buffer) => process.stderr.write(`[engine] ${d.toString()}`));
      child.on('message', (msg: { type?: string; port?: number; uiToken?: string; mcpUrl?: string; message?: string }) => {
        if (msg?.type === 'ready' && msg.port && msg.uiToken) {
          this.connection = { port: msg.port, uiToken: msg.uiToken, mcpUrl: msg.mcpUrl };
          this.restarts = 0;
          this.emit({ state: 'ready', connection: this.connection });
          resolve(this.connection);
        } else if (msg?.type === 'error') {
          this.emit({ state: 'failed', message: msg.message });
          reject(new Error(msg.message ?? 'Engine failed to start'));
        }
      });
      child.on('exit', (code) => {
        this.connection = undefined;
        this.child = undefined;
        if (this.quitting) return;
        this.restarts++;
        const delay = Math.min(30_000, 500 * 2 ** Math.min(this.restarts, 6));
        this.emit({ state: 'restarting', message: `Engine exited (code ${code}); restarting in ${Math.round(delay / 1000)} s` });
        setTimeout(() => void this.start().catch(() => undefined), delay);
      });
      child.postMessage({
        type: 'start',
        options: {
          dataDir: app.getPath('userData'),
          version: app.getVersion(),
          electronVersion: process.versions.electron,
          logLevel: process.env.ALIEN_LOG_LEVEL ?? 'info',
          refreshProvidersOnStart: true,
          // Only the standard profile may adopt secrets saved before per-profile scoping; a profile chosen with
          // ALIEN_USER_DATA_DIR (tests, second copies) never touches them.
          adoptLegacySecrets: !process.env.ALIEN_USER_DATA_DIR,
          allowedOrigins: process.env.ELECTRON_RENDERER_URL ? [new URL(process.env.ELECTRON_RENDERER_URL).origin] : [],
        },
      });
    });
    return this.readyPromise;
  }

  async stop(): Promise<void> {
    this.quitting = true;
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 8000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.postMessage({ type: 'stop' });
    });
  }
}
