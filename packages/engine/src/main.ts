/**
 * Engine process entry point.
 *
 * - Inside Electron it runs as a utility process: configuration arrives through `process.parentPort`, and the engine
 *   reports `{ type: 'ready', port, uiToken }` back to the main process.
 * - Standalone (`node main.js --data-dir <dir>`), it prints the ready message as one JSON line on stdout (used by
 *   integration and end-to-end tests).
 */
import { Engine, type EngineOptions } from './engine.js';

interface ParentPort {
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;

async function boot(options: EngineOptions): Promise<Engine> {
  const engine = await Engine.start(options);
  const shutdown = async (code = 0) => {
    await engine.stop().catch(() => undefined);
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('uncaughtException', (err) => {
    engine.log.error('uncaught exception', { err });
  });
  process.on('unhandledRejection', (reason) => {
    engine.log.error('unhandled rejection', { reason: String(reason) });
  });
  return engine;
}

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (parentPort) {
  parentPort.on('message', (e) => {
    const msg = e.data as { type?: string; options?: EngineOptions };
    if (msg?.type === 'start' && msg.options) {
      boot(msg.options)
        .then((engine) => {
          parentPort.postMessage({ type: 'ready', port: engine.port, uiToken: engine.uiToken, mcpUrl: engine.server.mcpUrl });
          parentPort.on('message', (ev) => {
            const m = ev.data as { type?: string };
            if (m?.type === 'stop') void engine.stop().then(() => process.exit(0));
          });
        })
        .catch((err: Error) => {
          parentPort.postMessage({ type: 'error', message: err.message, stack: err.stack });
          process.exit(1);
        });
    }
  });
} else if (argValue('--data-dir')) {
  const options: EngineOptions = {
    dataDir: argValue('--data-dir')!,
    port: argValue('--port') ? Number(argValue('--port')) : 0,
    uiToken: process.env.ALIEN_UI_TOKEN,
    logLevel: (argValue('--log-level') as EngineOptions['logLevel']) ?? 'info',
    refreshProvidersOnStart: !process.argv.includes('--no-provider-refresh'),
  };
  boot(options)
    .then((engine) => {
      process.stdout.write(`${JSON.stringify({ type: 'ready', port: engine.port, uiToken: engine.uiToken, mcpUrl: engine.server.mcpUrl })}\n`);
    })
    .catch((err: Error) => {
      process.stderr.write(`Engine failed to start: ${err.stack ?? err.message}\n`);
      process.exit(1);
    });
}
