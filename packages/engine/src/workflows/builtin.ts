import { nowIso, type CollaborationMode, type Participant, type WorkflowDefinition } from '@alien/shared';

/** Built-in custom-workflow templates (users can duplicate and edit them in the Workflow builder). */
export const BUILTIN_WORKFLOWS: WorkflowDefinition[] = [
  {
    id: 'wf_builtin_plan_build_review',
    name: 'Plan → build → verify → review',
    description: 'The lead plans and implements, the project tests verify it, and another agent reviews the result.',
    builtin: true,
    steps: [
      { id: 'plan', title: 'Plan', assignee: '@lead', prompt: 'Write a short, concrete implementation plan for:\n{{goal}}\nList the files you will change and how you will verify the result.', dependsOn: [], worktree: false, writeAccess: false, position: { x: 0, y: 80 } },
      {
        id: 'build',
        title: 'Implement',
        assignee: '@lead',
        prompt: 'Implement the following, following your plan.\nGoal:\n{{goal}}\n\nPlan:\n{{steps.plan.output}}',
        dependsOn: ['plan'],
        worktree: false,
        writeAccess: true,
        verification: ['{{testCommand}}'],
        position: { x: 280, y: 80 },
      },
      {
        id: 'review',
        title: 'Independent review',
        assignee: '@reviewer',
        prompt: 'Review the implementation of:\n{{goal}}\n\nImplementer summary:\n{{steps.build.summary}}\n\nVerification:\n{{steps.build.verification}}\n\nInspect the actual changes (git diff). Report concrete issues by severity.',
        dependsOn: ['build'],
        worktree: false,
        writeAccess: false,
        position: { x: 560, y: 80 },
      },
    ],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  },
  {
    id: 'wf_builtin_spec_compete_judge',
    name: 'Spec → competing implementations → judge',
    description: 'The lead writes a spec, the other agents implement it independently in isolated worktrees, tests run on each, and a judge picks the best on evidence.',
    builtin: true,
    steps: [
      { id: 'spec', title: 'Specification', assignee: '@lead', prompt: 'Write a precise specification and acceptance criteria for:\n{{goal}}', dependsOn: [], worktree: false, writeAccess: false, position: { x: 0, y: 80 } },
      {
        id: 'implement',
        title: 'Implement (each agent)',
        assignee: '@others',
        prompt: 'Implement this specification independently in your isolated worktree:\n{{steps.spec.output}}',
        dependsOn: ['spec'],
        worktree: true,
        writeAccess: true,
        verification: ['{{testCommand}}'],
        position: { x: 280, y: 80 },
      },
      {
        id: 'judge',
        title: 'Judge',
        assignee: '@judge',
        prompt: 'Compare the implementations below against the specification. Decide on evidence (tests, correctness, simplicity), not on how many agents agree.\n\nSpecification:\n{{steps.spec.output}}\n\n{{deps}}\n\nEnd with a line "VERDICT: <participant id>".',
        dependsOn: ['implement'],
        worktree: false,
        writeAccess: false,
        position: { x: 560, y: 80 },
      },
    ],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  },
  {
    id: 'wf_builtin_security_audit',
    name: 'Parallel security audit',
    description: 'Every agent audits the code independently (read-only); the lead consolidates the findings.',
    builtin: true,
    steps: [
      {
        id: 'audit',
        title: 'Audit (each agent)',
        assignee: '@all',
        prompt: 'Perform a focused security review of this project with respect to:\n{{goal}}\nReport findings with file paths, line numbers, severity and a suggested fix. Do not modify files.',
        dependsOn: [],
        worktree: false,
        writeAccess: false,
        position: { x: 0, y: 80 },
      },
      {
        id: 'consolidate',
        title: 'Consolidate findings',
        assignee: '@lead',
        prompt: 'Consolidate these independent audit results into one deduplicated, prioritized list. Note where auditors disagree and verify disputed findings against the code.\n\n{{deps}}',
        dependsOn: ['audit'],
        worktree: false,
        writeAccess: false,
        position: { x: 300, y: 80 },
      },
    ],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  },
];

export interface ModeChoice {
  mode: Exclude<CollaborationMode, 'automatic'>;
  reason: string;
}

/**
 * Automatic mode: an explainable, rule-based choice (no extra model calls). The user can always switch modes.
 */
export function chooseMode(goal: string, participants: Participant[], available: Set<string>): ModeChoice {
  const usable = participants.filter((p) => available.has(p.providerId));
  const writers = usable.filter((p) => p.permissions.fileWrite !== 'none');
  const text = goal.toLowerCase();
  if (usable.length <= 1) return { mode: 'single', reason: 'only one agent is available' };
  if (/\b(review|audit|critique|check my|look over)\b/.test(text)) {
    return { mode: 'review', reason: 'the request asks for a review; one agent implements or prepares and another reviews independently' };
  }
  if (/\b(compare|comparison|options|alternatives|trade-?offs?|which (approach|option|is better)|pros and cons|should (we|i))\b/.test(text)) {
    return { mode: 'debate', reason: 'the request asks to weigh alternatives; independent analyses followed by critique give better-calibrated answers' };
  }
  if (/\b(competing|several implementations|best implementation|prototype (two|three|multiple)|in parallel)\b/.test(text) && writers.length >= 2) {
    return { mode: 'consensus', reason: 'the request asks for competing implementations; they are built in isolated worktrees, verified with tests and judged on evidence' };
  }
  if (goal.length > 600 || /\b(implement|build|add|refactor|migrate|fix)\b/.test(text)) {
    return { mode: 'lead_workers', reason: 'an implementation task: the primary agent works on it and consults or delegates when useful' };
  }
  return { mode: 'lead_workers', reason: 'default for general tasks' };
}

export function parseVerdict(text: string): string | undefined {
  const matches = [...text.matchAll(/VERDICT:\s*([A-Za-z0-9_-]+)/gi)];
  return matches.length ? matches[matches.length - 1]![1]!.toUpperCase() : undefined;
}
