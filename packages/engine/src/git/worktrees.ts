import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  newId,
  nowIso,
  slugify,
  type CheckpointInfo,
  type Participant,
  type Project,
  type Session,
  type Task,
  type WorktreeInfo,
} from '@alien/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../observability/logger.js';
import type { Store } from '../persistence/store.js';
import type { WorktreeProvider } from '../sessions/workspaces.js';
import type { Git } from './git.js';

export interface MergeOutcome {
  merged: boolean;
  conflicts: string[];
  message: string;
  sha?: string;
}

/**
 * Isolated git worktrees for parallel/delegated write tasks, task-result commits with attribution trailers,
 * conflict prediction, merges and checkpoints. Worktrees live under a short root to stay clear of MAX_PATH.
 */
export class WorktreeService implements WorktreeProvider {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly git: Git,
    private readonly root: string,
    private readonly log: Logger,
  ) {}

  /** Serialize git operations per repository (git's index lock is per repository). */
  private withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const key = repo.toLowerCase();
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(key, next.catch(() => undefined));
    return next;
  }

  sessionWorktrees(projectId: string, sessionId: string): WorktreeInfo[] {
    return this.store.listWorktrees(projectId).filter((w) => w.sessionId === sessionId);
  }

  private emit(w: WorktreeInfo): WorktreeInfo {
    this.store.upsertWorktree(w);
    this.bus.emit({ type: 'worktree.updated', worktree: w });
    return w;
  }

  async ensureTaskWorktree(project: Project, session: Session, participant: Participant, task: Task): Promise<WorktreeInfo | undefined> {
    if (!project.isGitRepo) return undefined;
    const existing = task.worktreeId ? this.store.getWorktree(task.worktreeId) : undefined;
    if (existing && existing.status === 'active' && existsSync(existing.path)) return existing;
    return this.withRepoLock(project.path, async () => {
      const head = await this.git.headSha(project.path);
      if (!head) {
        this.log.warn('repository has no commits; cannot create a worktree', { project: project.path });
        return undefined;
      }
      const base = session.baseBranch ?? (await this.git.currentBranch(project.path)) ?? head;
      const projectKey = createHash('sha256').update(project.id).digest('hex').slice(0, 8);
      const path = join(this.root, projectKey, task.id.slice(-10));
      const branch = `murmur/${slugify(session.title, 24)}/${participant.id}-${task.id.slice(-6)}`;
      await this.git.addWorktree(project.path, path, branch, base);
      const info: WorktreeInfo = {
        id: newId('wt'),
        projectId: project.id,
        sessionId: session.id,
        taskId: task.id,
        participantId: participant.id,
        path,
        branch,
        baseRef: base,
        status: 'active',
        createdAt: nowIso(),
      };
      this.emit(info);
      const item = this.store.appendTimeline({
        sessionId: session.id,
        kind: 'status',
        actor: 'system',
        taskId: task.id,
        data: { kind: 'status', level: 'info', text: `${participant.displayName} works in an isolated worktree on branch ${branch} (base ${base}).` },
      });
      this.bus.emit({ type: 'timeline.upsert', item });
      return info;
    });
  }

  /** Commit the agent's changes in its worktree with attribution trailers. */
  async commitTaskResult(worktree: WorktreeInfo, task: Task, participant: Participant): Promise<{ sha?: string; files: { path: string; additions: number; deletions: number }[] }> {
    return this.withRepoLock(worktree.path, async () => {
      const sha = await this.git.commitAll(worktree.path, `${participant.displayName}: ${task.title}`.slice(0, 120), {
        'Murmuration-Agent': participant.id,
        'Murmuration-Task': task.id,
      });
      const files = await this.diffStat(worktree.path, `${worktree.baseRef}...HEAD`);
      return { sha, files };
    });
  }

  async diffStat(repo: string, range: string): Promise<{ path: string; additions: number; deletions: number }[]> {
    const res = await this.git.raw(repo, ['diff', '--numstat', range], { allowFailure: true });
    return res.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        const [a, d, ...p] = l.split('\t');
        return { path: p.join('\t'), additions: Number(a) || 0, deletions: Number(d) || 0 };
      });
  }

  async taskDiff(worktreeId: string): Promise<string> {
    const w = this.store.getWorktree(worktreeId);
    if (!w) throw new Error('Worktree not found');
    const project = this.store.getProject(w.projectId);
    if (!project) throw new Error('Project not found');
    const res = await this.git.raw(project.path, ['diff', '--no-color', `${w.baseRef}...${w.branch}`], { allowFailure: true });
    return res.stdout;
  }

  /** Merge a task branch into the project's current branch after predicting conflicts. Callers obtain approval first. */
  async merge(worktreeId: string): Promise<MergeOutcome> {
    const w = this.store.getWorktree(worktreeId);
    if (!w) throw new Error('Worktree not found');
    const project = this.store.getProject(w.projectId);
    if (!project) throw new Error('Project not found');
    return this.withRepoLock(project.path, async () => {
      // Commit anything left uncommitted in the worktree first.
      if (existsSync(w.path)) {
        await this.git.commitAll(w.path, `Murmuration: final changes for ${w.taskId ?? w.branch}`, { 'Murmuration-Agent': w.participantId ?? 'agent' }).catch(() => undefined);
      }
      const target = (await this.git.currentBranch(project.path)) ?? 'HEAD';
      const prediction = await this.git.predictConflicts(project.path, target, w.branch);
      if (!prediction.clean) {
        this.emit({ ...w, status: 'conflicted' });
        return { merged: false, conflicts: prediction.conflicts, message: `Merging ${w.branch} into ${target} would conflict in ${prediction.conflicts.length} file(s).` };
      }
      const status = await this.git.status(project.path);
      const dirty = status.files.filter((f) => f.index !== '?');
      if (dirty.length) {
        return { merged: false, conflicts: [], message: `The project has ${dirty.length} uncommitted change(s) on ${target}. Commit or checkpoint them before merging.` };
      }
      const res = await this.git.merge(project.path, w.branch, `Merge ${w.branch} (${w.participantId ?? 'agent'} · ${w.taskId ?? ''})`);
      if (!res.merged) {
        this.emit({ ...w, status: 'conflicted' });
        return { merged: false, conflicts: res.conflicts, message: 'Merge failed with conflicts; nothing was changed.' };
      }
      this.emit({ ...w, status: 'merged' });
      this.store.audit('system', 'git.merge', w.branch, { into: target, sha: res.sha });
      return { merged: true, conflicts: [], sha: res.sha, message: `Merged ${w.branch} into ${target}.` };
    });
  }

  async remove(worktreeId: string, deleteBranch = false): Promise<void> {
    const w = this.store.getWorktree(worktreeId);
    if (!w) return;
    const project = this.store.getProject(w.projectId);
    if (project) {
      await this.withRepoLock(project.path, async () => {
        await this.git.removeWorktree(project.path, w.path, true);
        if (deleteBranch) await this.git.deleteBranch(project.path, w.branch);
      });
    }
    this.emit({ ...w, status: 'removed' });
  }

  async checkpoint(project: Project, sessionId: string | undefined, description: string): Promise<CheckpointInfo> {
    if (!project.isGitRepo) throw new Error('Checkpoints require a git repository');
    return this.withRepoLock(project.path, async () => {
      const id = newId('cp');
      const { ref, sha } = await this.git.checkpoint(project.path, id, description);
      const cp: CheckpointInfo = { id, projectId: project.id, sessionId, ref, sha, description, createdAt: nowIso() };
      this.store.insertCheckpoint(cp);
      this.store.audit('user', 'git.checkpoint', project.path, { id, sha });
      return cp;
    });
  }

  async rollback(checkpointId: string): Promise<string> {
    const cp = this.store.getCheckpoint(checkpointId);
    if (!cp) throw new Error('Checkpoint not found');
    const project = this.store.getProject(cp.projectId);
    if (!project) throw new Error('Project not found');
    return this.withRepoLock(project.path, async () => {
      // Safety net: checkpoint the current state before rolling back.
      const safety = await this.git.checkpoint(project.path, newId('cp'), `before rollback to ${cp.id}`);
      await this.git.restoreCheckpoint(project.path, cp.sha);
      this.store.audit('user', 'git.rollback', project.path, { to: cp.sha, safety: safety.sha });
      return `Restored checkpoint “${cp.description}”. A safety checkpoint of the previous state was saved (${safety.sha.slice(0, 10)}).`;
    });
  }
}
