import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Engine, type EngineOptions } from '../src/engine.js';
import { MemoryCredentialStore } from '../src/platform/credentials.js';

export const FIXTURES = resolve(import.meta.dirname, 'fixtures');

/** A temporary directory whose path contains spaces (Windows path-handling coverage). */
export function tempDir(prefix = 'alien test'): string {
  const base = join(tmpdir(), 'alien ai tests');
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `${prefix} `));
}

export function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may still hold handles briefly */
  }
}

export function initRepo(dir: string, files: Record<string, string> = { 'README.md': '# test repo\n' }): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content, 'utf8');
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', windowsHide: true });
  git('init', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'initial');
}

export async function startTestEngine(dataDir: string, extra: Partial<EngineOptions> = {}): Promise<Engine> {
  const engine = await Engine.start({
    dataDir,
    credentials: new MemoryCredentialStore(),
    refreshProvidersOnStart: false,
    logLevel: 'warn',
    worktreeRoot: join(dataDir, 'wt'),
    ...extra,
  });
  engine.providers.configure('mock', { enabled: true, env: { ALIEN_MOCK_FAST: '1' } });
  return engine;
}

export async function waitFor<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 20_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export function mockScript(steps: unknown[]): string {
  return '```mock\n' + JSON.stringify({ steps }) + '\n```';
}
