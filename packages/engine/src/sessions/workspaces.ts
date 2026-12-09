import type { Participant, Project, Session, Task, WorktreeInfo } from '@alien/shared';

/** Where (and with which access) an agent turn runs. */
export interface Workspace {
  cwd: string;
  access: 'ro' | 'rw';
  writableRoots: string[];
  readableRoots: string[];
  worktree?: WorktreeInfo;
  branch?: string;
}

export interface WorktreeProvider {
  /** Create (or reuse) an isolated worktree for a write task. Returns undefined when not possible (not a git repo). */
  ensureTaskWorktree(project: Project, session: Session, participant: Participant, task: Task): Promise<WorktreeInfo | undefined>;
  sessionWorktrees(projectId: string, sessionId: string): WorktreeInfo[];
}

export class WorkspaceError extends Error {}

/**
 * Decides the working directory and access mode for a turn:
 * - user turns of a writer run read-write in the project directory (the primary holds the write lease);
 * - consultations, questions and reviews are read-only;
 * - delegated write tasks get an isolated git worktree; without one they may only run in the project directory while
 *   the requester is blocked waiting (the write lease is handed over), never concurrently with it.
 */
export class WorkspaceResolver {
  constructor(private readonly worktrees?: WorktreeProvider) {}

  readable(project: Project, session: Session): string[] {
    const roots = [project.path];
    if (this.worktrees) for (const w of this.worktrees.sessionWorktrees(project.id, session.id)) if (w.status === 'active') roots.push(w.path);
    return roots;
  }

  async resolve(
    project: Project,
    session: Session,
    participant: Participant,
    task: Task | undefined,
    opts: { requesterBlocked?: boolean; isolation?: 'shared' | 'isolated' } = {},
  ): Promise<Workspace> {
    const readableRoots = this.readable(project, session);
    const canWrite = participant.permissions.fileWrite !== 'none';
    const extra = participant.permissions.additionalDirectories;
    if (!task || task.kind === 'user_turn' || task.kind === 'workflow_step') {
      if (task?.kind === 'workflow_step' && task.writeAccess && canWrite && opts.isolation === 'isolated' && this.worktrees) {
        const wt = await this.worktrees.ensureTaskWorktree(project, session, participant, task);
        if (wt) return { cwd: wt.path, access: 'rw', writableRoots: [wt.path, ...extra], readableRoots: [...readableRoots, wt.path], worktree: wt, branch: wt.branch };
        throw new WorkspaceError('An isolated worktree could not be created (the project needs to be a git repository with at least one commit).');
      }
      const rw = canWrite && (task?.kind !== 'workflow_step' || task.writeAccess);
      return { cwd: project.path, access: rw ? 'rw' : 'ro', writableRoots: rw ? [project.path, ...extra] : [], readableRoots };
    }
    if (!task.writeAccess || !canWrite) {
      return { cwd: project.path, access: 'ro', writableRoots: [], readableRoots };
    }
    if (session.settings.useWorktrees && this.worktrees) {
      const wt = await this.worktrees.ensureTaskWorktree(project, session, participant, task);
      if (wt) return { cwd: wt.path, access: 'rw', writableRoots: [wt.path, ...extra], readableRoots: [...readableRoots, wt.path], worktree: wt, branch: wt.branch };
    }
    if (opts.requesterBlocked) {
      return { cwd: project.path, access: 'rw', writableRoots: [project.path, ...extra], readableRoots };
    }
    throw new WorkspaceError(
      'Write tasks need an isolated git worktree (the project is not a git repository or worktrees are disabled). ' +
        'Use wait=true so the work happens while you are paused, or ask for analysis/patches instead of direct edits.',
    );
  }
}
