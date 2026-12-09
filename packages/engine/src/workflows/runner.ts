import { existsSync } from 'node:fs';
import {
  extractSummary,
  type AgentMessage,
  type ArtifactRef,
  type FileRef,
  newId,
  nowIso,
  truncateMiddle,
  wrapUntrusted,
  type CollaborationMode,
  type Participant,
  type Project,
  type Session,
  type Task,
  type WorkflowDefinition,
  type WorkflowStep,
} from '@alien/shared';
import type { CollaborationService } from '../comms/collaboration.js';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../observability/logger.js';
import type { Store } from '../persistence/store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { chooseMode, parseVerdict } from './builtin.js';

export interface VerificationResult {
  command: string;
  passed: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
}

export interface WorkflowDeps {
  store: Store;
  bus: EventBus;
  collab: CollaborationService;
  providers: ProviderRegistry;
  log: Logger;
  /** Runs a verification command in a directory and records a test timeline item. */
  verify: (sessionId: string, cwd: string, command: string) => Promise<VerificationResult>;
  /** Project test command (configured or detected). */
  testCommand: (project: Project) => string | undefined;
  /** Called when a run starts and when it ends (session status is derived from it). */
  onActivityChanged?: (sessionId: string) => void;
}

interface StepResult {
  task: Task;
  participant: Participant;
  text: string;
  summary: string;
  ok: boolean;
  cwd: string;
  branch?: string;
  verification: VerificationResult[];
}

export const WORKFLOW_MODES: CollaborationMode[] = ['review', 'parallel', 'debate', 'consensus', 'automatic', 'custom'];

/**
 * Executes collaboration modes (review, parallel, debate, consensus, automatic) and custom workflows on top of the
 * communication engine. Every step is a tracked task in the shared timeline.
 */
interface ActiveRun {
  runId: string;
  cancelled: boolean;
  failed: boolean;
  error?: string;
  /** Resumed runs reuse the steps this run already finished. */
  resumed: boolean;
  /** Occurrence counters that make step keys deterministic: "<title>|<participant>#<n>". */
  occurrences: Map<string, number>;
}

const MODE_LABEL: Record<string, string> = {
  review: 'Implement & review',
  parallel: 'Parallel',
  debate: 'Debate',
  consensus: 'Consensus',
  automatic: 'Automatic',
  custom: 'Custom workflow',
};

export class WorkflowRunner {
  private readonly active = new Map<string, ActiveRun>();
  private stopping = false;

  constructor(private readonly deps: WorkflowDeps) {}

  isActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  cancel(sessionId: string): void {
    const run = this.active.get(sessionId);
    if (run) run.cancelled = true;
  }

  /** Engine shutdown: no further steps start; in-flight steps end with the agents. */
  shutdown(): void {
    this.stopping = true;
    for (const run of this.active.values()) run.cancelled = true;
  }

  /** Start a run in the background. The user's goal is recorded once, addressed to the whole team. */
  start(sessionId: string, goal: string, options: { mode?: CollaborationMode; workflowId?: string; files?: FileRef[]; images?: ArtifactRef[] } = {}): { runId: string; messageId: string } {
    if (this.stopping) throw new Error('The engine is shutting down.');
    if (this.active.has(sessionId)) throw new Error('A workflow is already running in this session. Stop it first.');
    const session = this.deps.store.getSession(sessionId);
    if (!session) throw new Error('Session not found');
    const runId = newId('wf');
    const files = options.files ?? [];
    const message = this.deps.store.insertMessage({
      id: newId('msg'),
      sessionId,
      from: 'user',
      to: 'broadcast',
      type: 'user',
      content: goal,
      files,
      artifacts: options.images ?? [],
      status: 'delivered',
      createdAt: nowIso(),
    });
    const item = this.deps.store.appendTimeline({ sessionId, kind: 'message', actor: 'user', messageId: message.id, data: { kind: 'message', message } });
    this.deps.bus.emit({ type: 'timeline.upsert', item });
    // Steps see referenced files as part of the goal.
    const fullGoal = files.length ? `${goal}\n\nReferenced files:\n${files.map((f) => `- ${f.path}`).join('\n')}` : goal;
    const now = nowIso();
    const mode: CollaborationMode = options.workflowId ? 'custom' : (options.mode ?? session.mode);
    this.deps.store.upsertWorkflowRun({
      id: runId,
      sessionId,
      mode,
      workflowId: options.workflowId ?? (mode === 'custom' ? session.workflowId : undefined),
      goal: fullGoal,
      messageId: message.id,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    });
    this.launch(runId, session, fullGoal, message, options, false);
    return { runId, messageId: message.id };
  }

  /**
   * Continue an interrupted (or failed) run: the strategy replays from the start, steps this run already finished are
   * reused instead of re-run, and the remaining steps run now.
   */
  resume(runId: string): void {
    if (this.stopping) throw new Error('The engine is shutting down.');
    const run = this.deps.store.getWorkflowRun(runId);
    if (!run) throw new Error('Workflow run not found');
    if (run.status !== 'interrupted' && run.status !== 'failed') throw new Error('Only an interrupted or failed run can be resumed.');
    if (this.active.has(run.sessionId)) throw new Error('A workflow is already running in this session. Stop it first.');
    const session = this.deps.store.getSession(run.sessionId);
    if (!session) throw new Error('Session not found');
    const message =
      (run.messageId ? this.deps.store.getMessage(run.messageId) : undefined) ??
      ({ id: run.messageId ?? newId('msg'), sessionId: session.id, from: 'user', to: 'broadcast', type: 'user', content: run.goal, files: [], artifacts: [], status: 'delivered', createdAt: run.createdAt } as AgentMessage);
    this.deps.store.upsertWorkflowRun({ ...run, status: 'running', error: undefined, endedAt: undefined, updatedAt: nowIso() });
    this.note(session.id, `Resuming the ${MODE_LABEL[run.mode] ?? run.mode} run: steps it already finished are reused; the rest runs now.`);
    this.launch(run.id, session, run.goal, message, { mode: run.mode, workflowId: run.workflowId }, true);
  }

  /** Give up on an interrupted or failed run. */
  discard(runId: string): void {
    const run = this.deps.store.getWorkflowRun(runId);
    if (!run) throw new Error('Workflow run not found');
    if (run.status === 'running' && this.active.get(run.sessionId)?.runId === runId) throw new Error('Stop the run first.');
    const now = nowIso();
    this.deps.store.upsertWorkflowRun({ ...run, status: 'cancelled', updatedAt: now, endedAt: now });
  }

  private launch(runId: string, session: Session, goal: string, message: AgentMessage, options: { mode?: CollaborationMode; workflowId?: string }, resumed: boolean): void {
    this.active.set(session.id, { runId, cancelled: false, failed: false, resumed, occurrences: new Map() });
    this.deps.onActivityChanged?.(session.id);
    void this.run(runId, session, goal, message, options)
      .catch((err: unknown) => {
        this.deps.log.error('workflow crashed', { runId, err });
        const a = this.active.get(session.id);
        if (a) {
          a.failed = true;
          a.error = (err as Error).message;
        }
      })
      .finally(() => {
        this.finish(runId, session.id);
        this.active.delete(session.id);
        if (!this.stopping) this.deps.onActivityChanged?.(session.id);
      });
  }

  /** Persist how the run ended. On engine shutdown it stays "running" and restart recovery marks it interrupted. */
  private finish(runId: string, sessionId: string): void {
    if (this.stopping) return;
    const a = this.active.get(sessionId);
    const run = this.deps.store.getWorkflowRun(runId);
    if (!run) return;
    const now = nowIso();
    const status = a?.cancelled ? 'cancelled' : a?.failed ? 'failed' : 'completed';
    this.deps.store.upsertWorkflowRun({ ...run, status, error: a?.error, updatedAt: now, endedAt: now });
  }

  private note(sessionId: string, text: string, level: 'info' | 'warning' | 'error' = 'info'): void {
    if (this.stopping) return; // the database may already be closing
    const item = this.deps.store.appendTimeline({ sessionId, kind: 'status', actor: 'system', data: { kind: 'status', level, text } });
    this.deps.bus.emit({ type: 'timeline.upsert', item });
  }

  private cancelled(sessionId: string): boolean {
    return this.active.get(sessionId)?.cancelled ?? true;
  }

  private async run(runId: string, session: Session, goal: string, message: AgentMessage, options: { mode?: CollaborationMode; workflowId?: string }): Promise<void> {
    const project = this.deps.store.getProject(session.projectId)!;
    const participants = this.deps.store.listParticipants(session.id);
    let mode = options.mode ?? session.mode;
    /** Plain turn for the primary agent, answering the goal message already in the timeline. */
    const direct = async () => {
      await this.deps.collab.sendUserMessage(session.id, goal, undefined, message.files, message);
    };
    try {
      if (options.workflowId || mode === 'custom') {
        const wf = this.deps.store.getWorkflow(options.workflowId ?? session.workflowId ?? '');
        if (!wf) throw new Error('No workflow selected for this session. Choose one in the Workflows page.');
        await this.runCustom(session, project, participants, goal, wf);
        return;
      }
      if (mode === 'automatic') {
        const available = new Set(
          this.deps.providers
            .list()
            // Unknown (still detecting) counts as available; only a confirmed missing or signed-out agent is excluded.
            .filter((p) => p.config.enabled && p.install.state !== 'not_installed' && p.auth.state !== 'unauthenticated')
            .map((p) => p.id),
        );
        const choice = chooseMode(goal, participants, available);
        this.note(session.id, `Automatic mode chose “${choice.mode.replace('_', ' ')}” because ${choice.reason}.`);
        mode = choice.mode;
        if (mode === 'single' || mode === 'lead_workers') return await direct();
      }
      if (mode === 'review') await this.runReview(session, project, participants, goal, direct);
      else if (mode === 'parallel') await this.runParallel(session, project, participants, goal);
      else if (mode === 'debate') await this.runDebate(session, participants, goal, direct);
      else if (mode === 'consensus') await this.runConsensus(session, project, participants, goal);
      else await direct();
    } catch (err) {
      if (err instanceof RunStopped) return; // cancelled or shutting down; finish() records how it ended
      this.deps.log.error('workflow failed', { runId, err });
      const a = this.active.get(session.id);
      if (a) {
        a.failed = true;
        a.error = (err as Error).message;
      }
      this.note(session.id, `Workflow stopped: ${(err as Error).message}`, 'error');
    }
  }

  // ───────────────────────────── primitives ─────────────────────────────

  private async step(
    session: Session,
    project: Project,
    participant: Participant,
    title: string,
    instructions: string,
    opts: { writeAccess?: boolean; isolated?: boolean; verification?: string[] } = {},
  ): Promise<StepResult> {
    // A stopped run (cancelled by the user, or the engine shutting down) starts no further step.
    if (this.cancelled(session.id)) throw new RunStopped();
    const writeAccess = Boolean(opts.writeAccess) && participant.permissions.fileWrite !== 'none';
    const active = this.active.get(session.id);
    // Deterministic key: the n-th request of this title to this participant within the run.
    const base = `${title}|${participant.id}`;
    const n = (active?.occurrences.get(base) ?? 0) + 1;
    active?.occurrences.set(base, n);
    const stepKey = `${base}#${n}`;
    const prior = active?.resumed ? this.deps.store.completedStep(active.runId, stepKey) : undefined;
    if (prior) this.note(session.id, `Reusing finished step “${title}” by ${participant.displayName}.`);
    // A step that was cut short continues from its partial work instead of starting from nothing.
    const unfinished = active?.resumed && !prior ? this.deps.store.unfinishedStep(active.runId, stepKey) : undefined;
    if (unfinished) {
      this.note(session.id, `Continuing interrupted step “${title}” with ${participant.displayName}.`);
      const partial = unfinished.partial?.trim();
      instructions = [
        'This step was interrupted before it finished (Murmuration was closed or the run was stopped). Continue it; do not start over.',
        partial ? `What you had produced before the interruption:\n${wrapUntrusted('partial-output', truncateMiddle(partial, 6000))}` : 'No output was recorded before the interruption.',
        opts.writeAccess ? 'The workspace may already contain some of your changes: inspect its current state first (for example `git status` and `git diff`) and build on it.' : '',
        `The original instructions follow.\n\n${instructions}`,
      ]
        .filter(Boolean)
        .join('\n\n');
    }
    const task =
      prior ??
      (await this.deps.collab.runStep(session.id, {
        assignee: participant.id,
        title,
        instructions,
        writeAccess,
        isolation: writeAccess && opts.isolated ? 'isolated' : 'shared',
        workflowRunId: active?.runId,
        stepKey,
      }));
    // Stopped while this step ran: its result may be partial (often just "cancelled"), so no later step may build on
    // it. The run ends here; resuming after a restart runs this step again.
    if (!prior && this.cancelled(session.id)) throw new RunStopped();
    if (active && (task.status === 'failed' || task.status === 'timed_out')) active.failed = true;
    const text = task.resultFull ?? '';
    const worktree = task.worktreeId ? this.deps.store.getWorktree(task.worktreeId) : undefined;
    const cwd = worktree && existsSync(worktree.path) ? worktree.path : project.path;
    const result: StepResult = {
      task,
      participant,
      text,
      summary: task.resultSummary ?? extractSummary(text).summary ?? truncateMiddle(text, 600),
      ok: task.status === 'completed',
      cwd,
      branch: worktree?.branch,
      verification: [],
    };
    for (const raw of opts.verification ?? []) {
      const command = raw.replace('{{testCommand}}', this.deps.testCommand(project) ?? '').trim();
      if (!command || !result.ok || this.cancelled(session.id)) continue;
      result.verification.push(await this.deps.verify(session.id, cwd, command));
    }
    return result;
  }

  private reviewers(participants: Participant[], lead: Participant): Participant[] {
    const explicit = participants.filter((p) => p.id !== lead.id && (p.role === 'reviewer' || p.role === 'judge'));
    return (explicit.length ? explicit : participants.filter((p) => p.id !== lead.id)).slice(0, 2);
  }

  private formatResults(results: StepResult[], label: string): string {
    return results
      .map((r) => {
        const v = r.verification.length ? `\nVerification: ${r.verification.map((x) => `${x.command} → ${x.passed ? 'PASSED' : `FAILED (exit ${x.exitCode})`}`).join('; ')}` : '';
        const b = r.branch ? `\nBranch: ${r.branch}` : '';
        return `### ${label} from \`${r.participant.id}\` (${r.participant.displayName})${b}${v}\n${r.ok ? truncateMiddle(r.text, 6000) : `(failed: ${r.task.error ?? 'unknown error'})`}`;
      })
      .join('\n\n');
  }

  // ───────────────────────────── strategies ─────────────────────────────

  private async runReview(session: Session, project: Project, participants: Participant[], goal: string, direct: () => Promise<void>): Promise<void> {
    const lead = participants.find((p) => p.id === session.primaryParticipantId)!;
    const reviewers = this.reviewers(participants, lead);
    if (!reviewers.length) {
      this.note(session.id, 'Review mode needs a second agent; running with the primary agent only.', 'warning');
      return direct();
    }
    this.note(session.id, `Review mode: ${lead.displayName} implements; ${reviewers.map((r) => r.displayName).join(' and ')} review independently (up to ${session.settings.reviewRounds} rounds).`);
    let impl = await this.step(session, project, lead, 'Implement', `${goal}\n\nImplement this in the project. Run the relevant tests if available. Finish with a summary of exactly what you changed.`, {
      writeAccess: true,
    });
    if (!impl.ok) return this.note(session.id, 'Implementation step failed; review skipped.', 'error');
    const rounds = session.settings.reviewRounds;
    for (let round = 1; round <= rounds && !this.cancelled(session.id); round++) {
      const reviews = await Promise.all(
        reviewers.map((r) =>
          this.step(
            session,
            project,
            r,
            `Review (round ${round})`,
            [
              `Independently review the implementation of this request:\n${goal}`,
              `Implementer's summary:\n${impl.summary}`,
              'Inspect the actual code changes yourself (for example with `git diff` and by reading the files). Check correctness, edge cases, tests and security.',
              'List concrete findings ordered by severity with file paths and line numbers. Do not modify files.',
              'End with exactly one line: "VERDICT: APPROVE" or "VERDICT: CHANGES_REQUESTED".',
            ].join('\n\n'),
          ),
        ),
      );
      const verdicts = reviews.map((r) => parseVerdict(r.text) ?? 'UNKNOWN');
      const approved = verdicts.every((v) => v === 'APPROVE');
      this.note(session.id, `Review round ${round}: ${reviews.map((r, i) => `${r.participant.displayName} → ${verdicts[i]}`).join(', ')}.`, approved ? 'info' : 'warning');
      if (approved) return this.note(session.id, 'All reviewers approved the change.');
      if (round === rounds) return this.note(session.id, `Review limit (${rounds} rounds) reached with open findings — see the last review.`, 'warning');
      impl = await this.step(
        session,
        project,
        lead,
        `Address review (round ${round})`,
        `Your implementation of:\n${goal}\nreceived these reviews:\n\n${this.formatResults(reviews, 'Review')}\n\nFor each finding: fix it, or explain precisely why you disagree (justified disagreement is fine). Then summarize what changed.`,
        { writeAccess: true },
      );
      if (!impl.ok) return this.note(session.id, 'Fix step failed; stopping the review loop.', 'error');
    }
  }

  private async runParallel(session: Session, project: Project, participants: Participant[], goal: string): Promise<void> {
    const writers = participants.filter((p) => p.permissions.fileWrite !== 'none');
    if (!project.isGitRepo) return this.note(session.id, 'Parallel mode needs a git repository for isolated worktrees.', 'error');
    if (writers.length < 2) this.note(session.id, 'Only one participant may write; running a single implementation.', 'warning');
    const testCommand = this.deps.testCommand(project);
    this.note(session.id, `Parallel mode: ${writers.map((w) => w.displayName).join(', ')} implement independently in isolated worktrees${testCommand ? `, each verified with \`${testCommand}\`` : ''}; then the lead compares.`);
    const results = await Promise.all(
      writers.map((w) =>
        this.step(session, project, w, 'Independent implementation', `${goal}\n\nImplement this independently. You work in your own isolated git worktree; other agents work on the same task in parallel. Run tests if available and summarize your approach and trade-offs.`, {
          writeAccess: true,
          isolated: true,
          verification: testCommand ? [testCommand] : [],
        }),
      ),
    );
    if (this.cancelled(session.id)) return;
    const lead = participants.find((p) => p.id === session.primaryParticipantId)!;
    await this.step(
      session,
      project,
      lead,
      'Compare implementations',
      `These independent implementations of:\n${goal}\nare available on separate branches:\n\n${this.formatResults(results, 'Implementation')}\n\nCompare them on evidence (verification results, correctness, simplicity, risk). Recommend which branch to merge (or how to combine them). Do not modify files.`,
    );
    this.note(session.id, 'Open Code review → Agent branches to inspect the diffs and merge the preferred branch.');
  }

  private async runDebate(session: Session, participants: Participant[], goal: string, direct: () => Promise<void>): Promise<void> {
    const project = this.deps.store.getProject(session.projectId)!;
    if (participants.length < 2) {
      this.note(session.id, 'Debate mode needs at least two agents.', 'warning');
      return direct();
    }
    this.note(session.id, `Debate mode: ${participants.length} agents give opening analyses, then ${session.settings.debateRounds} rebuttal round(s), then a synthesis.`);
    let positions = await Promise.all(
      participants.map((p) =>
        this.step(session, project, p, 'Opening analysis', `${goal}\n\nAnalyse this independently. Ground your reasoning in the repository where relevant. Give a clear recommendation, the reasoning behind it, risks and what evidence would change your mind. Do not modify files.`),
      ),
    );
    for (let round = 1; round <= session.settings.debateRounds && !this.cancelled(session.id); round++) {
      const previous = positions;
      positions = await Promise.all(
        participants.map((p, i) => {
          const own = previous[i]!;
          const others = previous.filter((_, j) => j !== i);
          return this.step(
            session,
            project,
            p,
            `Debate round ${round}`,
            `Question:\n${goal}\n\nYour current position:\n${truncateMiddle(own.text, 5000)}\n\nOther agents' positions:\n\n${this.formatResults(others, 'Position')}\n\nCritique the other positions where they are wrong or weak (with evidence), concede points that are right, and state your revised recommendation. Do not modify files.`,
          );
        }),
      );
    }
    const judge = participants.find((p) => p.id === session.settings.judgeParticipantId) ?? participants.find((p) => p.id === session.primaryParticipantId)!;
    await this.step(
      session,
      project,
      judge,
      'Synthesis',
      `Question:\n${goal}\n\nFinal positions after debate:\n\n${this.formatResults(positions, 'Position')}\n\nWrite the final answer for the user: the recommendation, where the agents agree, where they still disagree and why, and what evidence settled each point. Agreement alone is not proof — weigh the evidence. Do not modify files.`,
    );
  }

  private async runConsensus(session: Session, project: Project, participants: Participant[], goal: string): Promise<void> {
    const judge = participants.find((p) => p.id === session.settings.judgeParticipantId) ?? participants.find((p) => p.id === session.primaryParticipantId)!;
    const proposers = participants.filter((p) => p.id !== judge.id || participants.length === 1);
    const testCommand = this.deps.testCommand(project);
    const isolated = project.isGitRepo;
    this.note(session.id, `Consensus mode: ${proposers.map((p) => p.displayName).join(', ')} propose${isolated ? ' in isolated worktrees' : ''}; ${judge.displayName} judges on evidence (votes are not proof).`);
    const proposals = await Promise.all(
      proposers.map((p) =>
        this.step(session, project, p, 'Proposal', `${goal}\n\nPropose a solution${p.permissions.fileWrite !== 'none' && isolated ? ' and implement it in your isolated worktree' : ''}. Explain the design, the trade-offs and how you verified it.`, {
          writeAccess: isolated,
          isolated,
          verification: isolated && testCommand ? [testCommand] : [],
        }),
      ),
    );
    if (this.cancelled(session.id)) return;
    const decision = await this.step(
      session,
      project,
      judge,
      'Judge proposals',
      `You are the judge. Evaluate these proposals for:\n${goal}\n\n${this.formatResults(proposals, 'Proposal')}\n\nDecide on evidence — verification results, correctness, maintainability and risk — not on how many agents agree. Inspect the branches if needed. Do not modify files.\nEnd with exactly one line "VERDICT: <participant id>" naming the winning proposal, or "VERDICT: NONE".`,
    );
    const verdict = parseVerdict(decision.text);
    const winner = proposals.find((p) => p.participant.id.toUpperCase() === verdict);
    this.note(
      session.id,
      winner
        ? `Judge ${judge.displayName} selected ${winner.participant.displayName}${winner.branch ? ` (branch ${winner.branch})` : ''}. Review and merge it from Code review.`
        : `Judge ${judge.displayName} did not select a proposal (verdict: ${verdict ?? 'missing'}).`,
      winner ? 'info' : 'warning',
    );
  }

  private resolveAssignees(step: WorkflowStep, participants: Participant[], session: Session): Participant[] {
    const lead = participants.find((p) => p.id === session.primaryParticipantId)!;
    switch (step.assignee) {
      case '@lead':
        return [lead];
      case '@all':
        return participants;
      case '@others':
        return participants.filter((p) => p.id !== lead.id);
      case '@reviewer':
        return [participants.find((p) => p.role === 'reviewer') ?? participants.find((p) => p.id !== lead.id) ?? lead];
      case '@judge':
        return [participants.find((p) => p.id === session.settings.judgeParticipantId) ?? participants.find((p) => p.role === 'judge') ?? lead];
      default: {
        const p = participants.find((x) => x.id === step.assignee);
        if (!p) throw new Error(`Workflow step “${step.title}” is assigned to “${step.assignee}”, who is not in this session.`);
        return [p];
      }
    }
  }

  private async runCustom(session: Session, project: Project, participants: Participant[], goal: string, wf: WorkflowDefinition): Promise<void> {
    validateWorkflow(wf);
    this.note(session.id, `Running workflow “${wf.name}” (${wf.steps.length} steps).`);
    const results = new Map<string, StepResult[]>();
    const pending = new Map(wf.steps.map((s) => [s.id, s]));
    const running = new Map<string, Promise<void>>();
    const render = (template: string, step: WorkflowStep) =>
      template
        .replace(/\{\{goal\}\}/g, goal)
        .replace(/\{\{testCommand\}\}/g, this.deps.testCommand(project) ?? '')
        .replace(/\{\{steps\.([\w-]+)\.(output|summary|verification)\}\}/g, (_, id: string, field: string) => {
          const rs = results.get(id) ?? [];
          if (field === 'verification') return rs.flatMap((r) => r.verification.map((v) => `${v.command}: ${v.passed ? 'PASSED' : 'FAILED'}`)).join('\n') || '(none)';
          return rs.map((r) => (field === 'output' ? truncateMiddle(r.text, 6000) : r.summary)).join('\n\n---\n\n');
        })
        .replace(/\{\{deps\}\}/g, () => step.dependsOn.map((d) => this.formatResults(results.get(d) ?? [], `Result of “${pending.get(d)?.title ?? wf.steps.find((s) => s.id === d)?.title ?? d}”`)).join('\n\n'));
    let failed = false;
    while ((pending.size || running.size) && !failed && !this.cancelled(session.id)) {
      for (const [id, step] of [...pending]) {
        if (!step.dependsOn.every((d) => results.has(d))) continue;
        pending.delete(id);
        const assignees = this.resolveAssignees(step, participants, session);
        const prompt = render(step.prompt, step);
        const verification = (step.verification ?? []).map((v) => render(v, step)).filter((v) => v.trim());
        running.set(
          id,
          Promise.all(assignees.map((a) => this.step(session, project, a, step.title, prompt, { writeAccess: step.writeAccess, isolated: step.worktree, verification }))).then(
            (rs) => {
              results.set(id, rs);
              running.delete(id);
              if (this.cancelled(session.id)) return;
              if (rs.some((r) => !r.ok)) {
                failed = true;
                this.note(session.id, `Step “${step.title}” failed; dependent steps were not started.`, 'error');
              } else if (rs.some((r) => r.verification.some((v) => !v.passed))) {
                failed = true;
                this.note(session.id, `Verification failed in step “${step.title}”; dependent steps were not started.`, 'error');
              }
            },
            // A step that cannot start (e.g. no worktree possible) stops the workflow, but in-flight steps finish.
            (err: unknown) => {
              running.delete(id);
              if (err instanceof RunStopped) return; // the while condition ends the run
              failed = true;
              this.note(session.id, `Step “${step.title}” could not run: ${(err as Error).message}`, 'error');
            },
          ),
        );
      }
      if (running.size) await Promise.race(running.values());
      else if (pending.size) throw new Error('Workflow has steps whose dependencies can never complete.');
    }
    await Promise.all(running.values());
    if (failed) {
      const a = this.active.get(session.id);
      if (a) a.failed = true;
    }
    if (!failed && !this.cancelled(session.id)) this.note(session.id, `Workflow “${wf.name}” completed.`);
  }
}

/** Thrown at a step boundary once a run is cancelled or the engine is stopping, so no later step starts on a partial result. */
class RunStopped extends Error {
  constructor() {
    super('Workflow run stopped');
  }
}

/** Structural validation: unique ids, known dependencies, no cycles. */
export function validateWorkflow(wf: WorkflowDefinition): void {
  const ids = new Set<string>();
  for (const s of wf.steps) {
    if (!s.id || ids.has(s.id)) throw new Error(`Duplicate or empty step id “${s.id}”`);
    ids.add(s.id);
  }
  for (const s of wf.steps) for (const d of s.dependsOn) if (!ids.has(d)) throw new Error(`Step “${s.id}” depends on unknown step “${d}”`);
  const visiting = new Set<string>();
  const done = new Set<string>();
  const byId = new Map(wf.steps.map((s) => [s.id, s]));
  const visit = (id: string) => {
    if (done.has(id)) return;
    if (visiting.has(id)) throw new Error(`Workflow has a dependency cycle through “${id}”`);
    visiting.add(id);
    for (const d of byId.get(id)!.dependsOn) visit(d);
    visiting.delete(id);
    done.add(id);
  };
  for (const s of wf.steps) visit(s.id);
}
