# Collaboration modes and workflows

Choose a mode when you create a session; you can change it in the session header later. In the workflow modes (Review,
Parallel, Debate, Consensus, Automatic, Custom), **one message to the team starts a run**. Each step appears in the
timeline as a delegation from *Murmuration* to an agent, and in the Tasks panel with its status. To talk to one agent
during a run, pick it in the composer's recipient selector. **Stop** cancels the run and every in-flight turn; no
later step starts on a cancelled result.

**Restarts.** Runs are saved as they go. If the app closes during a run, the session shows a banner when you come back:
**Resume** keeps the steps that already finished and runs the rest (the step that was interrupted starts over);
**Discard** closes the run. A run that stopped with a failure offers **Retry** the same way.

| Mode | Use it when | What happens |
|---|---|---|
| **Single** | One agent is enough | Normal chat with one agent (shared memory and enabled tools still available). |
| **Lead & workers** | Most work | The lead works itself and consults or delegates when it judges it useful (`ask_agent`, `delegate_task`, `request_review`). |
| **Implement & review** | You want an independent check | Lead implements → reviewers review independently and end with a verdict → lead fixes or explains → repeat until approved or the round limit (default 2). |
| **Parallel** | You want alternatives to compare | Every writer implements in its own git worktree; the project tests run on each branch; the lead compares them on evidence. You merge the branch you prefer from Code review. |
| **Debate** | A design question | Independent analyses, rebuttal rounds where each agent sees the others' positions, then a synthesis that shows agreement, disagreement and evidence. |
| **Consensus** | Competing solutions, one decision | Proposals (implemented in worktrees for git projects) with verification, then a judge picks the winner on evidence. Votes are not proof. |
| **Automatic** | Not sure | Explainable rules pick one of the above and post the reason in the timeline. |
| **Custom** | Repeatable processes | Runs a saved workflow from the Workflow builder. |

Settings that shape runs (session settings): delegation depth (3), concurrent agents (4), task budget (40), turn budget
(12), task timeout (30 min), session budget (240 agent-minutes), debate rounds (2), review rounds (2), judge, and whether
delegated write tasks use worktrees.

## The Workflow builder

*Workflows* lists read-only **templates** and **your workflows**. Duplicate a template to edit it.

- **Steps** are nodes. Drag from a step's right handle to another step to say "B starts after A". Cycles are refused.
  Independent steps run in parallel.
- **Assigned to:** `@lead` (primary agent), `@reviewer`, `@judge`, `@others` (everyone except the lead), `@all`, or a
  specific participant handle such as `codex`.
- **Prompt templates:** `{{goal}}` (your message), `{{deps}}` (formatted results of the steps it depends on),
  `{{testCommand}}`, and `{{steps.<id>.output}}`, `{{steps.<id>.summary}}`, `{{steps.<id>.verification}}`.
- **May modify files / Isolated git worktree:** writers in parallel need their own worktree. Branches merge only with
  your approval.
- **Verification commands** (one per line) run in the step's directory after it finishes. A failure stops dependent
  steps.

Use a workflow with *Use in session* (opens New session in Custom mode with it selected), or pick it in New session →
Custom.

## Built-in templates

### Plan → build → verify → review

```
plan (@lead, read-only)  →  build (@lead, writes, verify: {{testCommand}})  →  review (@reviewer, read-only)
```

The reviewer's prompt includes `{{steps.build.summary}}` and `{{steps.build.verification}}`, so it reviews with the test
result in hand.

### Spec → competing implementations → judge

```
spec (@lead)  →  implement (@others, writes, isolated worktrees, verify)  →  judge (@judge)
```

### Parallel security audit

```
audit (@all, read-only)  →  consolidate (@lead)
```

## Example custom workflows

**Bug fix with a regression test first**

```
reproduce (@lead, writes, no verification): "Write a test that reproduces: {{goal}}. It must fail now. Do not fix the bug yet."
fix       (@lead, writes, verify {{testCommand}}): "Make the new test pass without weakening it. {{deps}}"
review    (@reviewer): "Review the fix and the test for: {{goal}}\n{{steps.fix.summary}}\nTests: {{steps.fix.verification}}"
```

The first step deliberately has no verification command, because its test is supposed to fail; the second step's
verification is the real gate.

**Migration with two reviewers**

```
migrate (@lead, writes)     verify: npm run build | {{testCommand}}
review-a (codex)            review-b (claude)        ← both depend on migrate, run in parallel
apply-feedback (@lead, writes): "{{deps}}"            verify: {{testCommand}}
```

**Documentation pass**

```
inventory (@others): "List public APIs in your area of the repo lacking docs."
write     (@lead, writes): "Document these: {{deps}}"
```

## Tips

- Agents treat each other's answers as claims to verify. Ask for evidence ("run the tests", "cite the line").
- Keep verification commands fast; they run after every writing step.
- Budgets and depth limits stop runaway delegation. If a run stops on a budget, the timeline says which one.
