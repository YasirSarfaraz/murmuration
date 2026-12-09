import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { redactDeep, redactSecrets } from '@alien/shared';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogRecord {
  time: string;
  level: LogLevel;
  component: string;
  msg: string;
  [key: string]: unknown;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(component: string): Logger;
}

interface LogSinkState {
  dir?: string;
  level: LogLevel;
  listeners: Set<(record: LogRecord) => void>;
  recentErrors: LogRecord[];
  console: boolean;
}

/**
 * Structured JSON-lines logger. Every record is redacted before it is written or forwarded. Files rotate daily and
 * files older than `retentionDays` are deleted at startup.
 */
export class LogSink {
  private readonly state: LogSinkState;

  constructor(options: { dir?: string; level?: LogLevel; console?: boolean; retentionDays?: number } = {}) {
    this.state = {
      dir: options.dir,
      level: options.level ?? 'info',
      listeners: new Set(),
      recentErrors: [],
      console: options.console ?? false,
    };
    if (options.dir) {
      mkdirSync(options.dir, { recursive: true });
      this.prune(options.retentionDays ?? 14);
    }
  }

  setLevel(level: LogLevel): void {
    this.state.level = level;
  }

  onRecord(listener: (record: LogRecord) => void): () => void {
    this.state.listeners.add(listener);
    return () => this.state.listeners.delete(listener);
  }

  recentErrors(): LogRecord[] {
    return [...this.state.recentErrors];
  }

  logger(component: string): Logger {
    const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => this.write(level, component, msg, fields);
    return {
      debug: (m, f) => emit('debug', m, f),
      info: (m, f) => emit('info', m, f),
      warn: (m, f) => emit('warn', m, f),
      error: (m, f) => emit('error', m, f),
      child: (sub) => this.logger(`${component}.${sub}`),
    };
  }

  private write(level: LogLevel, component: string, msg: string, fields?: Record<string, unknown>): void {
    if (LEVELS[level] < LEVELS[this.state.level]) return;
    const safeFields = fields ? redactDeep(normalizeErrors(fields)) : {};
    const record: LogRecord = { time: new Date().toISOString(), level, component, msg: redactSecrets(msg), ...safeFields };
    if (level === 'error' || level === 'warn') {
      this.state.recentErrors.push(record);
      if (this.state.recentErrors.length > 100) this.state.recentErrors.shift();
    }
    if (this.state.dir) {
      const file = join(this.state.dir, `engine-${record.time.slice(0, 10)}.jsonl`);
      try {
        appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
      } catch {
        /* logging must never crash the engine */
      }
    }
    if (this.state.console) {
      const line = `${record.time} ${level.toUpperCase().padEnd(5)} [${component}] ${record.msg}`;
      if (level === 'error') console.error(line, safeFields);
      else console.log(line);
    }
    for (const l of this.state.listeners) {
      try {
        l(record);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  private prune(retentionDays: number): void {
    if (!this.state.dir) return;
    const cutoff = Date.now() - retentionDays * 86_400_000;
    for (const name of readdirSync(this.state.dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const full = join(this.state.dir, name);
      try {
        if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
      } catch {
        /* ignore */
      }
    }
  }
}

function normalizeErrors(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v instanceof Error) out[k] = { name: v.name, message: v.message, stack: v.stack?.split('\n').slice(0, 8).join('\n') };
    else out[k] = v;
  }
  return out;
}

/** A logger that discards everything (tests). */
export function nullLogger(): Logger {
  const noop = () => undefined;
  const l: Logger = { debug: noop, info: noop, warn: noop, error: noop, child: () => l };
  return l;
}
