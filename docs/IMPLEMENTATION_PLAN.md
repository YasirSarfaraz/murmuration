# Implementation Plan and Acceptance Criteria

Stack (verified on this machine, see `docs/research/01-research-report.md`): Electron 45.6 (Node 24.23) · React 19.3 ·
Vite 8.4 / electron-vite 6 · Tailwind 4.3 · TypeScript 7.0 · zod 4 · `node:sqlite` · node-pty 1.1 (prebuilt ConPTY) ·
`@napi-rs/keyring` (Credential Manager) · MCP TS SDK v2.4 · ACP TS SDK 2.13 · Vitest 5 · Playwright 1.65 ·
electron-builder 26 (NSIS).

Status legend used in `docs/STATUS.md`: ✅ done and tested · 🟡 implemented, partially verified · ⬜ not started.

---

## Milestone 1 — Foundation, providers, single-agent chat

**Scope:** monorepo, shared protocol, engine process (HTTP + `/ui` WebSocket + token auth), SQLite with migrations,
structured logging with redaction, Windows process utilities (`.cmd` shims, PATH refresh, tree kill), provider registry
and manifests, detection, auth status, login/logout through ConPTY terminals, model discovery, Claude stream-json
driver, Codex app-server driver, generic ACP driver, deterministic mock provider, unified session with one agent and
streaming, Electron shell + UI (layout, Dashboard, Agents, Session chat).

**Acceptance criteria**
1. `npm test` passes: shared schema tests, persistence tests, process utilities (spaces in paths, `.cmd` shim, tree kill),
   driver parser tests from recorded real transcripts, mock-provider session tests.
2. The desktop app starts, the engine reports healthy, and the Agents page shows Claude Code and Codex as installed with
   correct auth state and models (live), Gemini/Antigravity/OpenCode as "not installed" with install guidance.
3. A user can create a session on a project folder, pick Claude (or Codex), send a message and see streamed output,
   tool events and the final answer; a permission request appears in the UI and its decision is enforced.
4. Messages persist across an app restart.

## Milestone 2 — Primary agent, cross-provider communication, delegation

**Scope:** MCP tool server (`/mcp`) with per-run tokens, `list_agents`, `ask_agent`, `delegate_task`, `send_message`,
`get_task_status`, `get_agent_response`, `wait_for_task`, `list_session_messages`, `cancel_task`, `report_progress`,
`complete_task`; router, task graph, inbox delivery, hand-off builder with `<SUMMARY>` protocol, wait-for graph cycle
detection, depth/budget/timeout/concurrency limits, cancellation propagation; MCP injection into Claude
(`--mcp-config`), Codex (`config.mcp_servers`), ACP (`mcpServers`); UI agent-communication panel.

**Acceptance criteria**
1. Integration tests with mock agents: sync consult, async delegation + automatic inbox delivery, review request,
   follow-up messages, depth limit, cycle rejection, budget exhaustion, timeout, cascading cancel, concurrency cap.
2. MCP client test exercises every tool through real HTTP with token binding and rejects forged/expired tokens.
3. Live (opt-in): Claude as primary asks Codex a question through `ask_agent` and incorporates the answer; and the
   reverse (Codex primary consults Claude).

## Milestone 3 — Parallel execution, worktrees, review, tasks, permissions

**Scope:** git service (status, branches, diff, log, worktrees, merge-tree conflict prediction, merge, checkpoints,
rollback), write leases, task-specific branches, parallel mode, review mode loop, task board UI, Review page (diffs,
comments, attribution, test results, merge status), permission profiles + PermissionManager + approval queue + audit log.

**Acceptance criteria**
1. Git tests on real temporary repositories (paths with spaces): worktree create/remove, conflict prediction, merge,
   checkpoint/rollback, attribution.
2. Two mock writers run in parallel in separate worktrees; a third agent in the main tree is read-only; merge requires
   approval.
3. Permission tests: denied paths outside roots, destructive command classification, approval round-trips, audit rows.

## Milestone 4 — Debate, consensus, memory, recovery, custom workflows, more providers

**Scope:** workflow engine with debate/consensus/review/parallel/automatic/custom definitions, judge with verification
evidence, shared memory (project/session/task) with FTS5 retrieval and memory tools, context compression (rolling
summaries), session recovery after restart (interrupted runs, resume native sessions), workflow builder UI, provider
manifests for Gemini CLI, Antigravity CLI, OpenCode, custom ACP agents.

**Acceptance criteria**
1. Mock-driven tests for each mode produce the expected message/task graph and persisted results.
2. Restart test: engine stopped mid-run → restarted → run marked interrupted → resume continues with the same native
   session id.
3. ACP driver passes an end-to-end test against a real ACP agent process (mock agent built on the ACP SDk).

## Milestone 5 — Tool registry, CLI-Anything, observability, advanced security

**Scope:** tool registry (built-ins, MCP servers, project scripts, CLI-Anything harnesses, custom tools), validation and
isolated install (pinned commit, approval), `list_tools`/`run_tool`, per-run transcripts, diagnostics page, metrics,
secret redaction everywhere, untrusted-content wrapping, Credential Manager storage for app-owned secrets, network
controls where supported.

**Acceptance criteria**
1. Registry tests: snapshot parsing, enable/disable, validation failures, `run_tool` permission checks, JSON parsing of
   tool output, output size caps.
2. Redaction tests over logs, transcripts and hand-offs (API keys, bearer tokens, private keys, connection strings).
3. Diagnostics shows provider health, engine status and recent errors.

## Milestone 6 — Testing, Windows validation, performance, docs, packaging

**Scope:** E2E tests (Playwright `_electron`) with the mock provider, live acceptance scenario script, Windows-specific
validation, performance (virtualized timeline, batched deltas), documentation set, NSIS installer and unpacked exe.

**Acceptance criteria**
1. `npm test` and `npm run test:e2e` pass; live acceptance tests pass on this machine for Claude ↔ Codex in both
   directions (Google agent optional and reported as unavailable if not installed).
2. `Murmuration Setup <version>.exe` installs and launches; the installed app detects agents and runs a mock session.
3. Documentation: installation, provider auth guide, architecture, developer guide, adapter guide, security,
   third-party notices, known limitations, roadmap, example workflows.

---

## Mandatory acceptance scenario (§19 of the brief)

Automated as `packages/engine/test/live/acceptance.live.test.ts` (opt-in with `ALIEN_LIVE_TESTS=1`) and reproducible
manually in the UI:

1. Engine detects Claude Code + Codex (installed, authenticated).
2. Temporary git repository with a small codebase and a failing test.
3. Session with Claude as primary, Codex (and Google's agent when available) as participants, Lead & workers mode.
4. User asks Claude to implement a feature; Claude inspects the repository and edits code itself.
5. Claude calls `ask_agent`/`delegate_task` → Codex receives the hand-off with project context, answers.
6. Claude receives the response automatically, critiques/incorporates it, optionally requests a review.
7. Changes are merged safely (worktree branch → session branch, conflict check, approval auto-granted by the test
   harness only for the scratch repository), tests run green, final answer produced.
8. The full collaboration history is queryable; the engine is restarted and the session history is still present.
9. The reverse run with Codex primary and Claude supporting.
