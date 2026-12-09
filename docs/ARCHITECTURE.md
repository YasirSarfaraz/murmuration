# Murmuration — Architecture

Murmuration is a local-first Windows desktop application in which AI coding agents from different providers
(Claude Code, Codex, Google's agent CLI, OpenCode and any ACP-compatible agent) work in **one unified conversation**,
talk to each other through a typed communication engine, share project context and memory, and execute work under
explicit permissions — using each user's existing CLI sign-ins rather than paid API access.

See `docs/research/01-research-report.md` for the evidence behind the decisions below.

---

## 1. Process model

```
┌──────────────────────────── Murmuration.exe (Electron 45) ────────────────────────────┐
│                                                                                     │
│  Main process (apps/desktop/src/main)                                               │
│   • window, tray, menus, native dialogs, single-instance lock                       │
│   • starts and supervises the Engine utility process; restarts it on crash          │
│   • hands the renderer {port, uiToken} through the preload bridge                   │
│                                                                                     │
│  Renderer (apps/desktop/src/renderer) — React UI, sandboxed, contextIsolation       │
│   • connects to ws://127.0.0.1:<port>/ui with the uiToken                           │
│                                                                                     │
│  Engine utility process (packages/engine) — Node runtime inside Electron            │
│   • HTTP server bound to 127.0.0.1 (random port)                                    │
│       /ui      WebSocket: JSON-RPC 2.0 commands + event stream (uiToken)            │
│       /mcp     MCP Streamable HTTP for agents (per-run bearer tokens)               │
│       /healthz                                                                      │
│   • spawns agent CLIs, terminals (ConPTY), git, tests, tools                        │
│   • owns the SQLite database (node:sqlite)                                          │
└─────────────────────────────────────────────────────────────────────────────────────┘
        │ stdio pipes (JSON lines / JSON-RPC)                  │ ConPTY
        ▼                                                      ▼
  claude.exe -p --stream-json   codex app-server   gemini --acp / agy acp / opencode acp   pwsh / cmd / bash / wsl
        │                              │                       │
        └──────────── MCP over HTTP → /mcp (inter-agent tools, shared memory, tool registry) ───────────┘
```

Why a separate engine process: crash isolation from the window, no UI jank from JSON parsing of agent streams, and the
same engine can be started headlessly by integration tests (it is plain Node + TypeScript). The engine uses only
prebuilt native modules (`node-pty`, `@napi-rs/keyring`); SQLite is Node's built-in `node:sqlite`.

Security of the local endpoints: bound to `127.0.0.1`, random port, 256-bit tokens; the UI token never reaches an agent
process; agent tokens are scoped to one agent run and revoked when it ends; Origin headers are checked on `/ui`.

---

## 2. Module map (packages/engine/src)

| Module | Responsibility |
|---|---|
| `server/` | HTTP server, `/ui` JSON-RPC over WebSocket, `/mcp` endpoint, auth tokens |
| `persistence/` | SQLite schema + migrations, repositories, append-only event log, FTS5 memory index |
| `providers/` | Provider adapter registry, capability model, detection, auth, model discovery, drivers |
| `providers/drivers/` | `claude-stream` (Claude Code stream-json + host control protocol), `codex-appserver` (Codex JSON-RPC), `acp` (generic ACP client), `mock` (deterministic) |
| `sessions/` | Unified sessions, participants, agent runs, native session ids, turn lifecycle, recovery |
| `comms/` | Communication engine: message envelope, router, inbox delivery, task graph, wait-for graph, budgets, loop prevention |
| `mcp/` | MCP tool server exposing `list_agents`, `ask_agent`, `delegate_task`, `send_message`, `request_review`, `get_task_status`, `get_agent_response`, `wait_for_task`, `list_session_messages`, `cancel_task`, `report_progress`, `complete_task`, memory and tool-registry tools |
| `workflows/` | Collaboration modes as workflow definitions + runner (single, lead/workers, parallel, debate, consensus, review, automatic, custom) |
| `context/` | Shared context layer: handoff builder, summaries, file references, compression, secret scrubbing |
| `permissions/` | Per-agent permission profiles, policy evaluation, approval queue, audit log |
| `git/` | Repository discovery, status, branches, worktrees, diff, merge-conflict detection, checkpoints, rollback |
| `terminal/` | ConPTY terminals (node-pty), shell profiles (PowerShell, cmd, Git Bash, WSL) |
| `tools/` | Tool registry: built-ins, MCP servers, project scripts, CLI-Anything harnesses, custom tools; validation; execution |
| `security/` | Secret redaction, untrusted-content wrapping, path guards, command risk classification |
| `platform/` | Windows process spawning (`.cmd` shims, PATH refresh from registry), process-tree kill, credential store |
| `observability/` | Structured JSON logs with redaction, per-run transcripts, metrics, diagnostics |

`packages/shared` holds the wire protocol (zod schemas + types) used by UI, engine and tests.

---

## 3. Provider adapter architecture

A provider is described by a **manifest** (data) plus a **driver** (code). Adding an ACP-compatible agent needs only a
manifest — no core changes.

```ts
interface ProviderManifest {
  id: string;                       // "claude", "codex", "gemini", "antigravity", "opencode", "mock", custom ids
  displayName: string; vendor: string; color: string;
  driver: 'claude-stream' | 'codex-appserver' | 'acp' | 'mock';
  binaries: { names: string[]; winPaths?: string[] };   // detection
  launch: { args: string[]; env?: Record<string,string> }; // driver-specific launch profile
  auth: { statusCommand?: string[]; loginCommand?: string[]; logoutCommand?: string[]; notes?: string };
  install: { command?: string[]; url?: string; notes?: string };
  verification: 'verified' | 'unverified';           // shown in the UI
}

interface ProviderDriver {
  capabilities(): ProviderCapabilities;              // explicit feature flags, never simulated
  detect(): Promise<DetectionResult>;                // installed? version? path?
  authStatus(): Promise<AuthStatus>;                 // signed-in / signed-out / unknown (+ plan, if exposed)
  listModels(): Promise<ModelInfo[]>;                // from the provider when supported
  usage?(): Promise<UsageSnapshot>;                  // only from supported mechanisms
  startSession(opts): Promise<AgentSession>;         // native session handle (resume id persisted)
}

interface AgentSession {                             // one native conversation (Claude session, Codex thread, ACP session)
  nativeSessionId?: string;
  send(input: TurnInput): Promise<TurnResult>;       // streams AgentEvent via onEvent
  steer?(text: string): Promise<void>;               // inject into a running turn where supported
  interrupt(): Promise<void>;                        // protocol-level cancel, then process-tree kill
  dispose(): Promise<void>;
  onEvent(listener: (e: AgentEvent) => void): Unsubscribe;
}
```

`ProviderCapabilities` flags: `streaming, multiTurnProcess, resume, cancel, steer, permissionRequests, modelDiscovery,
usage, contextWindow, mcp, toolEvents, images, sandbox, loginFlow, logoutFlow`. The UI renders unsupported features as
unavailable with the reason.

Normalized `AgentEvent` stream (every driver maps into it):
`turn_started · text_delta · text_completed · reasoning_delta · tool_started · tool_output · tool_completed ·
permission_request · plan_updated · usage · rate_limit · turn_completed · error`.

| Provider | Driver | Session | Streaming | Cancel | Permissions | Models | Quota |
|---|---|---|---|---|---|---|---|
| Claude Code | `claude-stream`: `claude -p --input-format/--output-format stream-json --permission-prompt-tool stdio --mcp-config … --strict-mcp-config` | `--session-id`/`--resume` | ✔ | interrupt control request → kill tree | `can_use_tool` → PermissionManager | host `initialize` | `rate_limit_event` |
| Codex | `codex-appserver`: `codex app-server` | `thread/start`/`thread/resume` | ✔ | `turn/interrupt` | approval server-requests | `model/list` | `account/rateLimits/read` |
| Gemini CLI | `acp`: `gemini --acp` | `session/new`/`session/load` | ✔ | `session/cancel` | `session/request_permission` | ACP config options | – |
| Antigravity CLI | `acp`: `agy acp` | as ACP | ✔ | ✔ | ✔ | as ACP | – |
| OpenCode | `acp`: `opencode acp` | as ACP | ✔ | ✔ | ✔ | as ACP | – |
| Custom ACP agent | `acp`: user command | as ACP | ✔ | ✔ | ✔ | as ACP | – |
| Mock | `mock` (in-process, deterministic script) | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ (fake) |

Authentication is always the provider's own flow: the engine opens a ConPTY terminal running the provider's login
command (`claude auth login`, `codex login`, `agy`, `gemini`, `opencode auth login`) or, for Codex, the app-server's
`account/login/start` browser flow. The app never reads provider token files.

**Accounts.** A manifest may declare `accountHome: { vars, verified }`: the CLI's documented variables for a separate
home (`CLAUDE_CONFIG_DIR`; `CODEX_HOME`; `GEMINI_CLI_HOME`; `XDG_DATA_HOME` + `XDG_CONFIG_HOME` for OpenCode). Adding an
account creates a provider *instance* `<baseId>-<slug>` whose effective config pins those variables to
`<dataDir>/accounts/<id>`; it has its own detection, sign-in terminal, quota and participants, and shares the base
driver. Antigravity's manifest sets `accountsUnsupported` (one fixed Credential Manager entry). Nothing routes work
between accounts automatically.

**Quota across restarts.** Quota a provider reports during a run (`updateUsage`) is also stored per provider; after a
restart, windows that have not reset yet are shown with "Last reported …" until the next run refreshes them.

**Images.** `TurnInput.images` carries validated attachments (`{path, mimeType}`). Claude receives base64 image
content blocks, Codex `{type: 'localImage', path}` inputs, ACP agents image content blocks when
`promptCapabilities.image` is advertised (otherwise a notice); manifests declare `capabilities.images` so the UI can
refuse to attach images for agents that cannot take them.

**Skill pack.** `CreateSessionOptions.pluginDirs` attaches the vendored skill folder per process: Claude via
`--plugin-dir`, Codex via `skills/extraRoots/set` before the thread starts. It is part of the runtime fingerprint, so
turning it on or off starts fresh agent processes.

---

## 4. Communication engine

### 4.1 Envelope (A2A-inspired)

```ts
interface AgentMessage {
  id: string; sessionId: string; taskId?: string; parentTaskId?: string; inReplyTo?: string;
  from: ParticipantRef;            // 'user' | agentId | 'system'
  to: ParticipantRef | 'broadcast';
  type: 'user' | 'delegation' | 'consultation' | 'question' | 'response' | 'progress' | 'review_request'
      | 'review_feedback' | 'disagreement' | 'clarification' | 'completion' | 'error' | 'cancellation' | 'system';
  content: string;                 // markdown
  context?: { summary?: string; files?: FileRef[]; artifacts?: ArtifactRef[]; memoryIds?: string[] };
  status: 'pending' | 'delivered' | 'read' | 'answered' | 'failed' | 'cancelled';
  createdAt: string;
}
```

### 4.2 Tasks

`Task {id, sessionId, parentTaskId, rootTaskId, kind, requester, assignee, title, instructions, status, depth,
writeAccess, worktreeId, budget, deadline, resultSummary, resultFull, error}`; status machine:
`queued → running → (input_required ↔ running) → completed | failed | cancelled | timed_out`.

### 4.3 Agent-facing MCP tools (server name `murmur`)

| Tool | Semantics |
|---|---|
| `list_agents` | participants in this session: id, provider, role, model, status, capabilities, permissions summary |
| `ask_agent(agent, question, context?, files?, wait=true, timeout_s?)` | consultation; sync returns the answer (bounded wait, then returns `{status:"running", task_id}`) |
| `delegate_task(agent, title, instructions, files?, write_access?, acceptance_criteria?, wait=false)` | delegated work; returns `task_id`; write access implies an isolated worktree unless the lead holds no write lease |
| `send_message(to, type, content, task_id?, in_reply_to?)` | progress / clarification / disagreement / any typed message |
| `request_review(agent, scope, focus?, wait?)` | review of a diff, files or a commit range |
| `get_task_status(task_id)` · `get_agent_response(task_id)` · `wait_for_task(task_ids, timeout_s)` | async coordination |
| `list_session_messages(filter?)` | read the shared timeline (bounded, summarized) |
| `cancel_task(task_id, reason)` | cancels the task and all descendants |
| `report_progress(task_id, message)` · `complete_task(task_id, summary, details?)` | worker → requester |
| `memory_search` · `memory_write` · `get_task_context` | shared memory / context hand-off |
| `list_tools` · `run_tool` | tool registry (permission-checked) |

Each agent run receives a bearer token bound to `{sessionId, participantId, agentRunId, taskId, depth}`; every tool
call is attributed and authorized from that binding — never from tool arguments.

### 4.4 Delivery

* **Synchronous consultation:** the router starts (or resumes) the target participant's native session, composes the
  hand-off prompt (§6), streams the target's turn into the unified timeline, and returns the final answer (with its
  `<SUMMARY>` section first) as the tool result.
* **Asynchronous:** the tool returns a `task_id`. On completion the router posts a `completion` message to the requester's
  **inbox**. If the requester is idle the inbox is delivered as a new turn automatically; if it is mid-turn the message
  is queued (or steered in where the provider supports `turn/steer`).
* Every message and task transition is persisted and emitted to the UI.

### 4.5 Loop prevention and limits

* Maximum delegation depth (default 3) — derived from the caller's token binding.
* Wait-for graph: a synchronous wait that would create a cycle (A waits on B while B asks A) is rejected with guidance
  ("your requester is blocked waiting on you — answer with stated assumptions or send a clarification message").
* Budgets per session and per task: max tasks, max agent turns, max wall-clock time, max concurrent runs (global and per
  provider), per-task timeout. Exceeding a budget fails the call with an explanatory error, never silently.
* Cancellation propagates to all descendant tasks and their agent runs.
* Duplicate-request detection: identical open requests from the same requester to the same assignee are coalesced.

---

## 5. Collaboration modes (workflow engine)

`workflows/runner.ts` (**WorkflowRunner**) executes the multi-step modes on top of the communication engine. In a
workflow mode, a user message addressed to the team starts a run. A message addressed to one agent, or sent while a run
is in progress, goes to that agent directly. Every step is a tracked task (`kind: workflow_step`, requester `system`)
created by `CollaborationService.runStep`, so steps show in the timeline, task list and budgets like any delegation.
Verification commands run through the same code path as *Run tests* and record test items. **Stop** cancels the run
and the agents' in-flight turns: every step checks for a stop before it starts and when it ends, so no later step is
ever built on a cancelled or partial result.

**Continuing an interrupted step.** When a resumed run reaches a step whose last attempt did not finish, the step is
sent again with its partial output (from the task or the agent run's final text, wrapped as untrusted) and the
instruction to continue from the workspace's current state.

**Persistence and resume.** Each run is a `workflow_runs` row (mode, goal, status, error). Every step carries a
deterministic key, `"<title>|<participant>#<n>"` (the n-th request of that title to that participant in the run),
stored on its task. On startup, runs left `running` are marked `interrupted`; the session shows a banner with
**Resume** (or **Retry** for a failed run). Resuming replays the same strategy: a step whose key already has a
completed task is reused without calling the agent, and the remaining steps run normally.

| Mode | Behavior (as implemented) |
|---|---|
| Single | One agent; only memory and tool-registry MCP tools are offered (no inter-agent tools). |
| Lead & workers | Primary agent works itself and uses the MCP tools to consult/delegate when *it* judges it useful. |
| Implement & review | Lead implements (write access) → up to two reviewers review independently and end with `VERDICT: APPROVE / CHANGES_REQUESTED` → lead addresses findings → repeat until all approve or `reviewRounds` is reached. |
| Parallel | Every writer implements independently in its own git worktree; the project test command verifies each branch; the lead compares on evidence; merging stays a user decision. |
| Debate | Independent opening analyses (read-only) → `debateRounds` rounds where each agent sees the others' positions → synthesis by the judge or lead. |
| Consensus | Proposals (in isolated worktrees for git projects) with verification → the judge decides on evidence and names the winner (`VERDICT: <participant>`); agreement is never treated as proof. |
| Automatic | Explainable rules (`chooseMode`: review / compare / competing implementations / implementation) pick a mode; the choice and reason are posted to the timeline. |
| Custom | A saved `WorkflowDefinition` DAG: steps `{id, title, assignee (@lead/@reviewer/@judge/@all/@others/participant), prompt template, dependsOn, writeAccess, worktree, verification[]}`. Independent steps run in parallel; a failed step or verification stops dependent steps. Templates: `{{goal}}`, `{{deps}}`, `{{testCommand}}`, `{{steps.<id>.output|summary|verification}}`. Built-in templates are read-only; validation rejects duplicate ids, unknown dependencies and cycles. |

---

## 6. Shared context and memory

* **Scopes:** project memory (conventions, architecture decisions, preferences), session memory (findings, plans,
  pending work), task context (instructions, file refs, artifacts, results).
* **Storage:** SQLite tables + FTS5 index (keyword retrieval; no paid embeddings). Semantic retrieval is an optional
  extension point.
* **Hand-off builder:** composes what a receiving agent needs — requester, task, instructions, acceptance criteria,
  relevant memory entries (FTS-ranked), file references (paths/ranges, not file bodies), recent relevant messages
  (summaries), and the response protocol (`<SUMMARY>` first). It never copies the whole conversation.
* **Rolling digest:** `context/memory.ts` keeps a deterministic digest per session (memory id `digest:<session>`),
  rebuilt about a second after activity from task summaries, decisions, test results and open requests, capped in size
  (no model call). Hand-offs include it as "Session so far", wrapped as untrusted data.
* **Progressive disclosure for agents** (the pattern popularized by claude-mem): `memory_search` returns a compact index
  (id, kind, title, a short excerpt); `memory_get` returns full entries by id; `session_digest` returns the digest. Tasks
  record which memories went into their hand-off (`context_memory_ids`), and the Memory panel shows that count.
* **Memory panel:** search, filter by kind, pin (pinned entries rank first in retrieval), delete and add.
* **Agent-written summary (on request):** `memory.summarize` runs one read-only step for the session's lead with the
  digest and recent messages; the result is stored as `summary:<session>` and hand-offs show it before the digest.
* **Secret scrubbing:** hand-offs pass through the redactor; `.env`-style files are never auto-attached.
* **Provenance:** content from other agents, repository files and tools is wrapped and labeled as untrusted data.

---

## 7. Git and workspaces

Git CLI only (no libgit). Features: discovery, status (porcelain v2), branches, log, unified diff, worktrees
(`git worktree add -b murmur/<session>/<agent>-<task>` under `%LOCALAPPDATA%\Murmuration\wt`), merge-conflict prediction
(`git merge-tree --write-tree`), merge with approval, checkpoints (hidden refs `refs/alien/checkpoints/*` created from
`git stash create`/commits) and rollback.

Write coordination: each working directory has at most one **write lease** holder. Other agents in the same directory
are read-only; parallel writers get their own worktree. Destructive git operations and any push require approval.

---

## 8. Permissions and approvals

Per-participant profile: `fileWrite (none|worktree|project)`, `shell (deny|ask|allowlist|allow)`, `network (deny|ask|allow)`,
`canDelegate`, `maxDepth`, `toolAllowlist`, `additionalDirectories`. Profiles map onto native controls (Claude
`--tools/--permission-mode/--add-dir` + `can_use_tool`; Codex `sandbox` + `approvalPolicy` + approval requests; ACP
`session/request_permission`). Every native permission request goes through the **PermissionManager**:

1. hard denies (paths outside allowed roots, credential stores, destructive commands without approval, pushes),
2. policy allows (reads inside the project, writes inside the agent's own worktree, allowlisted commands),
3. otherwise an **approval request** in the UI (allow once / allow for session / deny), with full details.

All decisions are audit-logged.

### Runs that are stopped while starting

Each agent run keeps one abort signal for its whole lifetime: queued, starting (process spawn) and running. A stop that
arrives while an agent process is still starting prevents the turn from starting. A stop that lands between "turn
sent" and "turn started" is applied again when the agent reports `turn_started`. A regression test covers this race.

---

## 8a. Tool registry

`tools/registry.ts` (**ToolRegistry**) backs the `list_tools` and `run_tool` MCP tools:

| Source | Behavior |
|---|---|
| Built-in | `git status/diff/log` (read-only, no prompt), `Run project tests` (asks), `npm scripts` (asks, off by default; script must exist in `package.json`). |
| Curated | `graphify` 0.9.128 (local code → knowledge graph). |
| CLI-Anything | 79 harnesses from a bundled snapshot of `registry.json` (Apache-2.0) pinned to revision `34f5195`. Third-party git recipes without a revision carry `pinAtInstall` and are pinned to the commit resolved at install time (`tools.resolvePin`); shell, npm-link and cargo recipes are shown but not installable from the app. `cli-hub` (which sends analytics) is never used. |
| Custom | A fixed argv prefix; agent arguments are appended as separate arguments. |
| MCP server | A stdio command or a URL (`https`, or `http` for localhost only), optionally with OAuth sign-in (`tools/mcp-oauth.ts`: a Credential-Manager-backed `OAuthClientProvider`, loopback callback, PKCE), connected with the MCP TypeScript SDK client (`tools/mcp-servers.ts`, a pool with a five-minute idle timeout). Validation connects and lists the server's tools; each tool is enabled separately and offered to agents as `mcp:<server>/<tool>` through `run_tool`. Secret environment variables and headers are read from the credential store when the server starts. |

Rules: nothing is installed automatically. The user clicks Install and confirms the exact command; it runs
`uv tool install --force <pinned spec>` with `UV_TOOL_DIR`/`UV_TOOL_BIN_DIR` set to the app's own folder, in a visible
terminal. Installed and custom tools must pass validation (`--help` responds) before they can be enabled. Every
execution uses an argv array (no shell), in the caller's own workspace, with secrets redacted from output. Anything that
executes code goes through the PermissionManager (`kind: tool`) unless the agent's profile allow-lists the tool; the
default allow-list is empty. Network tools are hidden from agents whose network policy is *deny*. Runs are recorded as
timeline tool items and in the audit log.

## 8b. MCP for every agent

The engine's MCP endpoint (`/mcp`, per-agent bearer token bound to session, participant and workspace) is attached to
every agent session. Collaboration tools are registered only when several agents collaborate. ACP agents without HTTP MCP
support launch `alien-mcp-stdio-bridge.cjs`: a dependency-free stdio ⇄ HTTP bridge written into the run folder and
executed with the app's own runtime (`ELECTRON_RUN_AS_NODE=1`). The URL and token are passed in its environment only.

---

## 9. Persistence

SQLite (`%APPDATA%\Murmuration\alien.db`, WAL). Tables: `projects, sessions, participants, agent_runs, messages, tasks,
events (append-only, per-session sequence), approvals, memories (+ FTS5), worktrees, checkpoints, workflows, tools,
settings, audit_log, workflow_runs, schema_migrations`. Migration 2 added `memories.pinned`, the task columns
`context_memory_ids`, `workflow_run_id` and `step_key`, and `workflow_runs`. Image attachments live as files under
`<dataDir>/attachments/<session>/`. Streaming deltas are transient; completed items are persisted. On startup any run
left `running` is marked `interrupted`; sessions offer **Resume**, which reattaches native sessions (`--resume`,
`thread/resume`, `session/load`) and resumes an interrupted workflow run.

---

## 10. UI

Dark theme by default, light theme available. Layout: left sidebar (projects, sessions), center (unified conversation
timeline), right sidebar (participants, tasks, context, run status), bottom panel (terminals, logs, tests,
diagnostics). Pages: Dashboard, Session (unified chat), Agents, Code review, Workflows (visual builder, @xyflow/react),
Tools, Terminals, Diagnostics, Settings. Agent identity colors and labels are consistent everywhere; inter-agent traffic
is visually distinct from user ↔ agent messages.

**Design and motion** follow the *bento-ui-motion-grid* skill chosen by the user: grey trays holding white inner cards
and a few dark emphasis cards, radii 22/14, two-layer soft shadows, Inter with tabular figures, and a single accent.
The skill's exact timing functions are ported in `renderer/src/lib/motion.ts` and injected as CSS `linear()` easings:
spring (ζ≈0.55, ~12 % overshoot) for things that travel, soft (critically damped) for crossfades and theme changes,
expo for opacity reveals. Motion includes the staggered bento intro (full length once per launch, about 3× faster on
later visits), odometer digits, breathing live dots, typing dots and a real-data sparkline. `prefers-reduced-motion`
turns all of it off.

---

## 11. Observability and reliability

Structured JSON logs with redaction (`logs/engine-*.jsonl`), per-run transcripts (`runs/<runId>.jsonl`: raw provider
I/O after redaction), task lifecycle events in the database, provider health checks, retry with backoff for transient
spawn/connection failures, rate-limit handling (pause → wait/switch/cancel choices), graceful shutdown that interrupts
turns before killing process trees, and crash recovery on restart.
