import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { newId, nowIso, type TerminalInfo, type TerminalProfile } from '@alien/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../observability/logger.js';
import { buildChildEnv, IS_WINDOWS, killProcessTree, resolveExecutable } from '../platform/process.js';

interface IPty {
  pid: number;
  onData(cb: (data: string) => void): { dispose(): void };
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}
interface PtyModule {
  spawn(file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv; useConpty?: boolean }): IPty;
}

interface TerminalEntry {
  info: TerminalInfo;
  pty: IPty;
  buffer: string;
  pending: string;
  flushTimer?: NodeJS.Timeout;
  onExit?: (code: number | null) => void;
}

const MAX_BUFFER = 256 * 1024;

/** ConPTY terminals (node-pty) for user shells and provider login/install flows. */
export class TerminalManager {
  private readonly terminals = new Map<string, TerminalEntry>();
  private ptyModule?: PtyModule;

  constructor(
    private readonly bus: EventBus,
    private readonly log: Logger,
  ) {}

  private pty(): PtyModule {
    if (!this.ptyModule) {
      const require = createRequire(import.meta.url);
      this.ptyModule = require('node-pty') as PtyModule;
    }
    return this.ptyModule;
  }

  async availableProfiles(profiles: TerminalProfile[]): Promise<TerminalProfile[]> {
    return Promise.all(
      profiles.map(async (p) => ({ ...p, available: existsSync(p.command) || Boolean(await resolveExecutable([p.command])) })),
    );
  }

  async create(options: {
    command: string;
    args?: string[];
    cwd?: string;
    title: string;
    purpose: TerminalInfo['purpose'];
    providerId?: string;
    cols?: number;
    rows?: number;
    env?: Record<string, string | undefined>;
    onExit?: (code: number | null) => void;
  }): Promise<TerminalInfo> {
    const cwd = options.cwd && existsSync(options.cwd) ? options.cwd : homedir();
    const resolved = existsSync(options.command) ? options.command : ((await resolveExecutable([options.command])) ?? options.command);
    const env = await buildChildEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor', ...options.env });
    const pty = this.pty().spawn(resolved, options.args ?? [], {
      name: 'xterm-256color',
      cols: options.cols ?? 120,
      rows: options.rows ?? 30,
      cwd,
      env,
      useConpty: IS_WINDOWS ? true : undefined,
    });
    const info: TerminalInfo = {
      id: newId('term'),
      title: options.title,
      shell: resolved,
      cwd,
      purpose: options.purpose,
      providerId: options.providerId,
      status: 'running',
      createdAt: nowIso(),
    };
    const entry: TerminalEntry = { info, pty, buffer: '', pending: '', onExit: options.onExit };
    this.terminals.set(info.id, entry);
    pty.onData((data) => {
      entry.buffer = (entry.buffer + data).slice(-MAX_BUFFER);
      entry.pending += data;
      if (!entry.flushTimer) {
        entry.flushTimer = setTimeout(() => {
          entry.flushTimer = undefined;
          const chunk = entry.pending;
          entry.pending = '';
          if (chunk) this.bus.emit({ type: 'terminal.data', terminalId: info.id, data: chunk });
        }, 16);
      }
    });
    pty.onExit(({ exitCode }) => {
      if (entry.flushTimer) clearTimeout(entry.flushTimer);
      if (entry.pending) this.bus.emit({ type: 'terminal.data', terminalId: info.id, data: entry.pending });
      entry.pending = '';
      entry.info = { ...entry.info, status: 'exited', exitCode };
      this.bus.emit({ type: 'terminal.exit', terminalId: info.id, exitCode });
      this.log.info('terminal exited', { id: info.id, purpose: info.purpose, exitCode });
      try {
        entry.onExit?.(exitCode);
      } catch (err) {
        this.log.warn('terminal exit hook failed', { err });
      }
    });
    this.bus.emit({ type: 'terminal.created', terminal: info });
    this.log.info('terminal created', { id: info.id, purpose: info.purpose, command: resolved });
    return info;
  }

  write(id: string, data: string): void {
    const t = this.terminals.get(id);
    if (!t || t.info.status !== 'running') throw new Error('Terminal not running');
    t.pty.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const t = this.terminals.get(id);
    if (t && t.info.status === 'running') {
      try {
        t.pty.resize(cols, rows);
      } catch {
        /* resize races with exit */
      }
    }
  }

  async kill(id: string): Promise<void> {
    const t = this.terminals.get(id);
    if (!t) return;
    if (t.info.status === 'running') {
      try {
        t.pty.kill();
      } catch {
        /* ignore */
      }
      if (t.pty.pid) await killProcessTree(t.pty.pid);
    }
    this.terminals.delete(id);
  }

  list(): TerminalInfo[] {
    return [...this.terminals.values()].map((t) => t.info);
  }

  buffer(id: string): string {
    return this.terminals.get(id)?.buffer ?? '';
  }

  count(): number {
    return this.terminals.size;
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.terminals.keys()].map((id) => this.kill(id)));
  }
}
