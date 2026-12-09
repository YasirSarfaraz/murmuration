import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import crossSpawn from 'cross-spawn';

export const IS_WINDOWS = process.platform === 'win32';

/** Environment variables that must never leak from the engine into agent or tool processes. */
const ENGINE_PRIVATE_ENV = ['ALIEN_UI_TOKEN', 'ALIEN_ENGINE_SECRET', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE'];

let cachedRegistryPath: { value: string; at: number } | undefined;

function expandWindowsEnv(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? (env[key] ?? whole) : whole;
  });
}

/**
 * Read the user + machine PATH from the registry so CLIs installed after the app started are found without a
 * restart. Falls back to the process PATH. Cached for 15 seconds.
 */
export async function getFreshPath(): Promise<string> {
  const current = process.env.PATH ?? process.env.Path ?? '';
  if (!IS_WINDOWS) return current;
  if (cachedRegistryPath && Date.now() - cachedRegistryPath.at < 15_000) return cachedRegistryPath.value;
  try {
    const script =
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
      "[Environment]::GetEnvironmentVariable('Path','Machine');" +
      "'::SPLIT::';" +
      "[Environment]::GetEnvironmentVariable('Path','User')";
    const { stdout } = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeoutMs: 8000,
    });
    const [machine = '', user = ''] = stdout.split('::SPLIT::');
    const parts = [...current.split(delimiter), ...machine.trim().split(delimiter), ...user.trim().split(delimiter)]
      .map((p) => expandWindowsEnv(p.trim(), process.env))
      .filter(Boolean);
    const seen = new Set<string>();
    const merged = parts.filter((p) => {
      const key = p.toLowerCase().replace(/[\\/]+$/, '');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const value = merged.join(delimiter);
    cachedRegistryPath = { value, at: Date.now() };
    return value;
  } catch {
    return current;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve an executable by name (or absolute path). On Windows, `.exe` wins over `.cmd`/`.bat` shims for the same
 * base name, and explicit extra locations are checked after PATH.
 */
export async function resolveExecutable(names: string[], extraPaths: string[] = []): Promise<string | undefined> {
  const searchPath = await getFreshPath();
  const dirs = searchPath.split(delimiter).filter(Boolean);
  const exts = IS_WINDOWS ? ['.exe', '.cmd', '.bat', '.com', ''] : [''];

  for (const name of names) {
    if (isAbsolute(name)) {
      if (isFile(name)) return name;
      continue;
    }
    const hasExt = extname(name) !== '';
    for (const dir of dirs) {
      const candidates = hasExt ? [join(dir, name)] : exts.map((e) => join(dir, name + e));
      for (const candidate of candidates) {
        if (isFile(candidate)) return candidate;
      }
    }
  }
  for (const p of extraPaths) {
    const expanded = IS_WINDOWS ? expandWindowsEnv(p, process.env) : p.replace(/^~(?=$|[\\/])/, process.env.HOME ?? '~');
    if (existsSync(expanded) && isFile(expanded)) return expanded;
  }
  return undefined;
}

export function isWindowsScript(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return IS_WINDOWS && (ext === '.cmd' || ext === '.bat');
}

/** Build a child environment: inherit the user's environment, drop engine-private values, apply overrides. */
export async function buildChildEnv(overrides: Record<string, string | undefined> = {}): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ENGINE_PRIVATE_ENV) delete env[key];
  const freshPath = await getFreshPath();
  if (IS_WINDOWS) {
    for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k];
    env.Path = freshPath;
  } else {
    env.PATH = freshPath;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/**
 * Spawn a process with arguments passed as an argv array. `.cmd`/`.bat` shims are routed through cross-spawn, which
 * escapes arguments for cmd.exe (Node refuses to spawn them directly since CVE-2024-27980). Never uses `shell: true`.
 */
export function spawnProcess(command: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  const opts: SpawnOptions = { windowsHide: true, ...options, shell: false };
  if (isWindowsScript(command)) return crossSpawn(command, args, opts);
  return nodeSpawn(command, args, opts);
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  /** stdout hit `maxOutputBytes` and was cut. */
  truncated?: boolean;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

/** Run a command to completion, capturing output (bounded) with a timeout that kills the whole process tree. */
export function runCommand(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const started = Date.now();
  const max = options.maxOutputBytes ?? 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    let truncated = false;
    child.stdout?.on('data', (d: string) => {
      if (stdout.length < max) stdout += d;
      else truncated = true;
    });
    child.stderr?.on('data', (d: string) => {
      if (stderr.length < max) stderr += d;
    });
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            if (child.pid) void killProcessTree(child.pid);
          }, options.timeoutMs)
        : undefined;
    const onAbort = () => {
      if (child.pid) void killProcessTree(child.pid);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, timedOut, durationMs: Date.now() - started, ...(truncated ? { truncated } : {}) });
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

/** Kill a process and all of its descendants. Resolves once the kill command has completed. */
export function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (!pid || pid <= 0) return resolve();
    if (IS_WINDOWS) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    resolve();
  });
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
