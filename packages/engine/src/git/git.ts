import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { GitBranchInfo, GitFileStatus, GitLogEntry, GitStatus } from '@alien/shared';
import { buildChildEnv, resolveExecutable, runCommand, type RunResult } from '../platform/process.js';

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly code: number | null,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

/** Thin, argv-only wrapper around the git CLI. */
export class Git {
  private binary?: string;

  private async bin(): Promise<string> {
    if (this.binary) return this.binary;
    this.binary = (await resolveExecutable(['git'], ['C:\\Program Files\\Git\\cmd\\git.exe'])) ?? 'git';
    return this.binary;
  }

  async raw(cwd: string, args: string[], options: { allowFailure?: boolean; timeoutMs?: number; input?: string; env?: Record<string, string> } = {}): Promise<RunResult> {
    const env = await buildChildEnv({ GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...options.env });
    const res = await runCommand(await this.bin(), ['-c', 'core.quotepath=off', '-c', 'core.longpaths=true', ...args], {
      cwd,
      env,
      timeoutMs: options.timeoutMs ?? 120_000,
      input: options.input,
      maxOutputBytes: 32 * 1024 * 1024,
    });
    if (res.code !== 0 && !options.allowFailure) {
      throw new GitError(`git ${args[0]} failed: ${(res.stderr || res.stdout).trim().split(/\r?\n/).slice(-3).join(' ')}`, res.stderr, res.code);
    }
    return res;
  }

  async isRepo(path: string): Promise<boolean> {
    if (!existsSync(path)) return false;
    const res = await this.raw(path, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true, timeoutMs: 15_000 });
    return res.code === 0 && res.stdout.trim() === 'true';
  }

  async topLevel(path: string): Promise<string | undefined> {
    const res = await this.raw(path, ['rev-parse', '--show-toplevel'], { allowFailure: true });
    return res.code === 0 ? res.stdout.trim() : undefined;
  }

  async init(path: string): Promise<void> {
    await this.raw(path, ['init', '-b', 'main']);
  }

  async currentBranch(path: string): Promise<string | undefined> {
    const res = await this.raw(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
    return res.code === 0 ? res.stdout.trim() : undefined;
  }

  async headSha(path: string): Promise<string | undefined> {
    const res = await this.raw(path, ['rev-parse', 'HEAD'], { allowFailure: true });
    return res.code === 0 ? res.stdout.trim() : undefined;
  }

  async status(path: string): Promise<GitStatus> {
    if (!(await this.isRepo(path))) return { isRepo: false, ahead: 0, behind: 0, files: [], clean: true };
    const res = await this.raw(path, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']);
    const status: GitStatus = { isRepo: true, ahead: 0, behind: 0, files: [], clean: true };
    const entries = res.stdout.split('\0');
    for (let i = 0; i < entries.length; i++) {
      const line = entries[i]!;
      if (!line) continue;
      if (line.startsWith('# branch.head ')) status.branch = line.slice(14) === '(detached)' ? undefined : line.slice(14);
      else if (line.startsWith('# branch.oid ')) status.headSha = line.slice(13) === '(initial)' ? undefined : line.slice(13);
      else if (line.startsWith('# branch.upstream ')) status.upstream = line.slice(18);
      else if (line.startsWith('# branch.ab ')) {
        const m = /\+(\d+) -(\d+)/.exec(line);
        if (m) {
          status.ahead = Number(m[1]);
          status.behind = Number(m[2]);
        }
      } else if (line.startsWith('1 ')) {
        const parts = line.split(' ');
        const xy = parts[1]!;
        status.files.push({ index: xy[0]!, worktree: xy[1]!, path: parts.slice(8).join(' ') });
      } else if (line.startsWith('2 ')) {
        const parts = line.split(' ');
        const xy = parts[1]!;
        const file: GitFileStatus = { index: xy[0]!, worktree: xy[1]!, path: parts.slice(9).join(' ') };
        file.origPath = entries[++i];
        status.files.push(file);
      } else if (line.startsWith('u ')) {
        const parts = line.split(' ');
        status.files.push({ index: 'U', worktree: 'U', path: parts.slice(10).join(' ') });
      } else if (line.startsWith('? ')) {
        status.files.push({ index: '?', worktree: '?', path: line.slice(2) });
      }
    }
    status.clean = status.files.length === 0;
    return status;
  }

  async diff(path: string, options: { staged?: boolean; ref?: string; file?: string; includeUntracked?: boolean } = {}): Promise<string> {
    return (await this.diffDetailed(path, options)).patch;
  }

  /** Like diff(), and says whether the patch was cut at the output limit (32 MB), so the UI can tell the user. */
  async diffDetailed(path: string, options: { staged?: boolean; ref?: string; file?: string; includeUntracked?: boolean } = {}): Promise<{ patch: string; truncated: boolean }> {
    const args = ['diff', '--no-color', '--no-ext-diff'];
    if (options.staged) args.push('--cached');
    if (options.ref) args.push(options.ref);
    if (options.file) args.push('--', options.file);
    const first = await this.raw(path, args);
    let truncated = Boolean(first.truncated);
    let patch = first.stdout;
    if (options.includeUntracked && !options.ref && !options.staged) {
      const st = await this.status(path);
      for (const f of st.files.filter((x) => x.index === '?').slice(0, 200)) {
        const res = await this.raw(path, ['diff', '--no-color', '--no-index', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', f.path], { allowFailure: true });
        patch += res.stdout;
        truncated ||= Boolean(res.truncated);
      }
    }
    return { patch, truncated };
  }

  async log(path: string, limit = 50, ref?: string): Promise<GitLogEntry[]> {
    const sep = '\x1f';
    const end = '\x1e';
    const args = ['log', `-n${limit}`, `--pretty=format:%H${sep}%an${sep}%aI${sep}%s${sep}%(trailers:key=Murmuration-Agent,key=Alien-Agent,valueonly,separator=%x2C)${end}`];
    if (ref) args.push(ref);
    const res = await this.raw(path, args, { allowFailure: true });
    if (res.code !== 0) return [];
    return res.stdout
      .split(end)
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => {
        const [sha, author, date, subject, agent] = r.split(sep);
        return { sha: sha!, author: author!, date: date!, subject: subject!, trailers: agent ? { 'Murmuration-Agent': agent.trim() } : undefined };
      });
  }

  async branches(path: string): Promise<GitBranchInfo[]> {
    const res = await this.raw(path, ['for-each-ref', '--format=%(refname:short)%09%(objectname)%09%(upstream:short)%09%(HEAD)', 'refs/heads']);
    return res.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        const [name, sha, upstream, head] = l.split('\t');
        return { name: name!, sha: sha!, upstream: upstream || undefined, current: head === '*' };
      });
  }

  async checkout(path: string, branch: string, create = false): Promise<void> {
    await this.raw(path, create ? ['switch', '-c', branch] : ['switch', branch]);
  }

  async addWorktree(repo: string, worktreePath: string, branch: string, baseRef: string): Promise<void> {
    mkdirSync(join(worktreePath, '..'), { recursive: true });
    await this.raw(repo, ['worktree', 'add', '-b', branch, worktreePath, baseRef]);
  }

  async removeWorktree(repo: string, worktreePath: string, force = false): Promise<void> {
    await this.raw(repo, ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath], { allowFailure: !force });
    await this.raw(repo, ['worktree', 'prune'], { allowFailure: true });
  }

  async deleteBranch(repo: string, branch: string): Promise<void> {
    await this.raw(repo, ['branch', '-D', branch], { allowFailure: true });
  }

  /** Commit everything in a working tree (used for agent worktrees). Returns the new sha, or undefined if clean. */
  async commitAll(path: string, message: string, trailers: Record<string, string> = {}): Promise<string | undefined> {
    await this.raw(path, ['add', '-A']);
    const st = await this.raw(path, ['diff', '--cached', '--quiet'], { allowFailure: true });
    if (st.code === 0) return undefined;
    const trailerText = Object.entries(trailers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n');
    const full = trailerText ? `${message}\n\n${trailerText}` : message;
    await this.raw(path, ['-c', 'user.name=Murmuration', '-c', 'user.email=murmuration@localhost', 'commit', '--no-verify', '-F', '-'], { input: full });
    return this.headSha(path);
  }

  /** Predict conflicts of merging `theirs` into `ours` without touching any working tree (git ≥ 2.38). */
  async predictConflicts(repo: string, ours: string, theirs: string): Promise<{ clean: boolean; conflicts: string[] }> {
    const res = await this.raw(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', ours, theirs], { allowFailure: true });
    if (res.code === 0) return { clean: true, conflicts: [] };
    if (res.code === 1) {
      const lines = res.stdout.split(/\r?\n/).filter(Boolean);
      return { clean: false, conflicts: lines.slice(1) };
    }
    throw new GitError(`merge-tree failed: ${res.stderr.trim()}`, res.stderr, res.code);
  }

  async merge(repo: string, branch: string, message: string): Promise<{ merged: boolean; conflicts: string[]; sha?: string }> {
    const res = await this.raw(repo, ['-c', 'user.name=Murmuration', '-c', 'user.email=murmuration@localhost', 'merge', '--no-ff', '--no-edit', '-m', message, branch], { allowFailure: true });
    if (res.code === 0) return { merged: true, conflicts: [], sha: await this.headSha(repo) };
    const st = await this.status(repo);
    const conflicts = st.files.filter((f) => f.index === 'U' || f.worktree === 'U').map((f) => f.path);
    await this.raw(repo, ['merge', '--abort'], { allowFailure: true });
    return { merged: false, conflicts };
  }

  /**
   * Checkpoint the current working tree state (tracked + untracked) to a hidden ref without changing the index or
   * working tree. Returns the commit sha stored at refs/alien/checkpoints/<id>.
   */
  async checkpoint(repo: string, id: string, description: string): Promise<{ ref: string; sha: string }> {
    const head = await this.headSha(repo);
    const ref = `refs/alien/checkpoints/${id}`;
    // Build a commit of the full working tree using a temporary index.
    const tmpIndex = join(repo, '.git', `alien-index-${id}`);
    const env = { GIT_INDEX_FILE: tmpIndex };
    try {
      if (head) await this.raw(repo, ['read-tree', 'HEAD'], { env });
      await this.raw(repo, ['add', '-A'], { env });
      const tree = (await this.raw(repo, ['write-tree'], { env })).stdout.trim();
      const args = ['-c', 'user.name=Murmuration', '-c', 'user.email=murmuration@localhost', 'commit-tree', tree, '-m', `Murmuration checkpoint: ${description}`];
      if (head) args.push('-p', head);
      const sha = (await this.raw(repo, args)).stdout.trim();
      await this.raw(repo, ['update-ref', ref, sha]);
      return { ref, sha };
    } finally {
      try {
        const { rmSync } = await import('node:fs');
        rmSync(tmpIndex, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /** Restore the working tree to a checkpoint (tracked files) — destructive; callers must obtain approval first. */
  async restoreCheckpoint(repo: string, sha: string): Promise<void> {
    await this.raw(repo, ['read-tree', '--reset', '-u', sha]);
    await this.raw(repo, ['clean', '-fd'], { allowFailure: true });
    const head = await this.headSha(repo);
    if (head) await this.raw(repo, ['read-tree', 'HEAD']);
  }

  async version(): Promise<string | undefined> {
    const res = await runCommand(await this.bin(), ['--version'], { timeoutMs: 10_000 }).catch(() => undefined);
    return res?.stdout.trim();
  }
}
