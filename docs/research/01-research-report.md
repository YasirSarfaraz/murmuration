# Research Report — Repository Evaluation, Provider Verification and Reuse Decisions

Date: 2026-12-08 · Host: Windows 11 (10.0.26300, x64) · Node 24.16 · Git 2.52 · Go 1.25.5 · Python 3.13

This report records what was inspected, what was verified on this machine, and what was decided.
Every claim about provider behavior below is marked **[verified]** (observed live on this machine),
**[source]** (read from a repository or official documentation, not executed) or **[unverified]**.

---

## 1. Specified repositories

### 1.1 Agent Orchestrator — `OrchestratorInc/agent-orchestrator`

| Item | Finding |
|---|---|
| License | Apache-2.0 (root `LICENSE`; `frontend/package.json` says MIT) |
| Activity | 15.5k stars, pushed 2026-12-08 (daily) |
| Size | ~515k lines of Go (non-test) + ~604k lines of Go tests + ~737k lines of TS/TSX in `frontend/src` |
| Stack | Go daemon (chi, SQLite via modernc + goose + sqlc, CDC change log → SSE), Electron 44 + React 19 + TanStack + Tailwind 4 + shadcn, xterm.js, native PTY/ConPTY runtime (go-pty), ACP drivers (coder/acp-go-sdk), MCP Go SDK |
| Toolchain | **Go ≥ 1.27.4 required** (`backend/go.mod`); the build also compiles tmux, cloudflared, a browser runtime and an ACP runtime bundle |
| Non-local components | `private/ao-cloud` submodule (private repo), cloud agents, mobile apps, WorkOS login, PostHog + Sentry telemetry |

**Architecture strengths (worth reusing as patterns):**
- Loopback-only daemon with REST/SSE/WebSocket; the desktop shell is a client of the daemon.
- "Durable facts, derived status": only raw facts are persisted; display status is computed at read time.
- Per-session provider hosts that survive UI restarts; explicit controller generation fencing.
- Codex driven through the native **app-server** protocol; Claude Code through `@agentclientprotocol/claude-agent-acp`;
  ~20 other agents through a shared ACP driver with per-agent launch profiles (`gemini --acp`, `agy acp`, `opencode acp`, `qwen --acp`, `copilot --acp`, `cursor-agent acp`).
- MCP server exposed to agents with orchestration tools: `capabilities`, `session_list/get/read/search/wait`,
  `session_spawn/send/interrupt/stop/restore/fork/switch`, `pending_list/respond`, `report`.
- Detailed Windows handling: ConPTY host, `.cmd` shim resolution, process-tree identity checks before kill,
  credential redaction rules for command labels.
- Account model: a subscription account = a CLI config directory (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`) signed in by the
  CLI's own login; "AO never reads a token".

**Limitations for this project:**
- Its core paradigm is a fleet/Kanban of independent workers converging on pull requests. Agent-to-agent interaction
  is session-level (spawn/send/wait/read) rather than typed messages (consultation, review feedback, disagreement…)
  inside one unified conversation, and there are no debate/consensus modes.
- Forking 1.85M lines means owning a fast-moving product (daily pushes) including cloud, mobile and telemetry code that
  must be stripped, plus a Go 1.27 toolchain not present here. Understanding its invariants well enough to change the
  core safely is a multi-month effort.

**Decision:** Do **not** fork. Reuse its *architecture* (loopback engine separate from the UI, SQLite facts + derived
status, persisted event log, per-provider native protocol drivers, MCP tool server for agents, worktree isolation,
redaction rules) and re-implement it in a single TypeScript codebase focused on the unified multi-agent conversation.
No AO source files are copied; where its documented behavior informed a design (launch flags, Credential Manager
target names, redaction rules), it is credited in `THIRD_PARTY_NOTICES.md`.

### 1.2 PAL MCP Server — `BeehiveInnovations/pal-mcp-server`

| Item | Finding |
|---|---|
| License | Apache-2.0 (GitHub reports "Other" only because the appendix copyright line is filled in: "Copyright 2025 Beehive Innovations") |
| Activity | 11.9k stars, pushed 2026-11-23 |
| Stack | Python MCP server; most tools (`chat`, `consensus`, `codereview`, `debug`, `thinkdeep`, `planner`…) call model **APIs** (Gemini, OpenAI, OpenRouter, Azure, Grok, Ollama) |
| `clink` | ~1.7k lines: spawns `claude`, `codex`, `gemini` CLIs as subprocesses, writes the prompt to stdin, waits for exit, parses JSON/JSONL; role presets (`default`, `planner`, `codereviewer`) with system prompts; `<SUMMARY>` extraction; 20k-char response cap; `continuation_id` conversation memory |

**Limitations:** clink is one-shot and blocking (no streaming, no turn cancellation, no permission bridging, no native
session continuity). Its shipped defaults disable safety controls: Codex runs with
`--dangerously-bypass-approvals-and-sandbox`, Gemini with `--yolo`. The API-based tools require paid API keys,
which conflicts with the subscription-first requirement.

**Decision:** Do not embed PAL as a service (that would duplicate orchestration). Port the *ideas* that work:
role presets with dedicated system prompts, the `<SUMMARY>` convention for compact hand-offs (full response kept in
history), response size caps, continuation across calls. Explicitly reject its bypass defaults. PAL can still be
added by a user as an optional MCP server through the tool registry (API keys required, off by default).

### 1.3 CLI-Anything — `HKUDS/CLI-Anything`

| Item | Finding |
|---|---|
| License | Apache-2.0 |
| Activity | 71.9k stars, pushed 2026-11-20 |
| Content | 79 registered harnesses (`registry.json`): Python Click CLIs named `cli-anything-<app>` (GIMP, Blender, LibreOffice, Draw.io, Mermaid, Inkscape, Kdenlive, OBS, Zotero, …), each with `--json` output and a `SKILL.md` for agent discovery; `cli-hub` package manager |
| Registry entry | `name, display_name, version, description, requires, homepage, source_url, install_cmd, entry_point, skill_md, category, contributors` |

**Security findings:**
- `cli-hub/cli_hub/analytics.py` sends PostHog/Umami analytics and fingerprints the calling agent
  (environment variables and parent-process names such as `claude`, `codex`, `gemini`).
- `install_cmd` installs from the **unpinned `main` branch** (`pip install git+https://github.com/HKUDS/CLI-Anything.git#subdirectory=…`).
- Some harnesses send content to third-party services (e.g. the Mermaid harness renders via `mermaid.ink`).

**Decision:** Integrate at the data level: ship a registry snapshot, show each harness's metadata/requirements/network
behavior, install individually **on explicit user approval** into an isolated environment (`uv tool install` with
the commit pinned to the snapshot), verify the entry point, then expose enabled harnesses to agents through the tool
registry (`list_tools` / `run_tool`, JSON output, per-tool permission checks). Never invoke `cli-hub`.

---

## 2. Additional open-source projects evaluated

| Project | License | Status | Use |
|---|---|---|---|
| `agentclientprotocol/typescript-sdk` (`@agentclientprotocol/sdk` 2.13) | Apache-2.0 | active | **Dependency** — generic ACP client driver (Gemini CLI, Antigravity CLI, OpenCode, Qwen, Copilot, Cursor, custom) and the mock ACP agent used in tests |
| `modelcontextprotocol/typescript-sdk` v2 (`@modelcontextprotocol/server`/`node`/`client` 2.4) | MIT/Apache-2.0 | active | **Dependency** — the engine's MCP server exposing inter-agent tools; client used in tests |
| `microsoft/node-pty` 1.1.0 | MIT | active | **Dependency** — ConPTY terminals; ships prebuilt N-API binaries for win32-x64 (no compiler needed, verified in the tarball) |
| `xtermjs/xterm.js` 6 | MIT | active | **Dependency** — terminal rendering |
| `Brooooooklyn/keyring-node` (`@napi-rs/keyring`) | MIT | active | **Dependency** — Windows Credential Manager access (prebuilt) |
| `xyflow/xyflow` (`@xyflow/react` 13) | MIT | active | **Dependency** — visual workflow builder |
| `a2aproject/A2A` | Apache-2.0 | active | **Concepts** — task states (submitted/working/input-required/completed/canceled/failed), messages with parts, artifacts; adopted for the internal envelope |
| `iOfficeAI/AionUi` | Apache-2.0 | active | Reference — Electron multi-CLI "cowork" app on Windows |
| `generalaction/emdash` | Apache-2.0 | active | Reference — parallel agents in worktrees (Electron) |
| `BloopAI/vibe-kanban` | Apache-2.0 | sunsetting | Reference only |
| `stravu/crystal` | MIT | now Nimbalyst | Reference only |
| `smtg-ai/claude-squad` | **AGPL-3.0** | active | **Excluded** — copyleft, tmux-based |
| `zed-industries/codex-acp` | — | **archived** | Not used — the Codex app-server is the official integration path |
| `agentclientprotocol/claude-agent-acp` | Apache-2.0 | active | Not used — wraps the proprietary Claude Agent SDK; see §4 policy |

### 2.1 Repositories suggested by the user during implementation (evaluated 2026-12-08)

| Project | License | Size / activity | Finding | Decision |
|---|---|---|---|---|
| `obra/superpowers` 7.0.2 (`22f0b46`) | MIT | 236 files, pushed 2026-12-08 | Skills methodology (brainstorming, writing-plans, executing-plans, test-driven-development, systematic-debugging, verification-before-completion, requesting/receiving-code-review, using-git-worktrees, dispatching-parallel-agents, subagent-driven-development). Ships plugin manifests for Claude Code, Codex, Antigravity, Cursor and others. No telemetry found. | **Bundled as an optional skill pack** (MIT notice kept). Attached per session only: `claude --plugin-dir`, and Codex skill roots. The user's global agent configuration is never modified. Its verification and review discipline also shapes the built-in review/consensus prompts. |
| `Graphify-Labs/graphify` 0.9.128 | Apache-2.0 / MIT | 1,420 files, Python ≥ 3.11 | Codebase → knowledge graph. Code is parsed locally with tree-sitter (deterministic, no LLM, nothing leaves the machine). CLI `graphify extract/update/query/path/explain` and MCP server `graphify-mcp`. Query log is opt-in; no telemetry. | **Curated optional tool** in the registry: installed on approval into an isolated `uv tool` environment, version pinned. Provides the "repository indexing / shared context" capability through `run_tool` and/or its MCP server. |
| `paperclipai/paperclip` | MIT | 17k files | Agent "company" orchestrator: org charts, budgets, governance approvals, heartbeats, goal ancestry, atomic task checkout. | **Ideas only** (running it alongside would duplicate orchestration). Adopted: goal ancestry in hand-offs (the "why" travels with every task), single-assignee task checkout, explicit budgets and approval gates. |
| `affaan-m/ECC` | MIT | 4,951 files | Very large harness-configuration collection (agents, commands, hooks, rules, MCP configs, security guidance). | Not bundled: size, and its hooks change agent behavior globally. Users can add it as an external skill pack. Its security guidance was reviewed for the threat model. |
| `morluto/rea` | MIT | 10k files | Reverse-engineering toolkit for agents (native binaries, Electron/.NET apps, websites) with an MCP server. | **Excluded from defaults.** Dual-use; the brief forbids reverse-engineering provider authentication or circumventing subscription limits. A user may still add it manually as a custom MCP server for their own projects. The app never applies it to provider CLIs. |

Runtime choices also verified: Node's built-in `node:sqlite` works with FTS5 (SQLite 3.53) **[verified]**, which
removes a native-module ABI problem; no Visual Studio Build Tools are installed, so only prebuilt native modules are
acceptable **[verified]**.

---

## 3. Provider capabilities (installed on this machine)

### 3.1 Claude Code 2.1.339 — `%USERPROFILE%\.local\bin\claude.exe`

| Capability | Mechanism | Status |
|---|---|---|
| Detection / version | `claude --version` | [verified] |
| Auth status | `claude auth status` → JSON (`loggedIn`, `authMethod: "claude.ai"`, `subscriptionType`, `loginExpiresAt`) | [verified] |
| Login / logout | `claude auth login` / `claude auth logout` (Anthropic's own flow, run in a terminal) | [source] |
| Headless streaming | `claude -p --input-format stream-json --output-format stream-json --verbose` | [verified] |
| Multi-turn in one process | send further `{"type":"user",…}` lines on stdin | [verified] — 3 turns in one process |
| Permission requests | `--permission-prompt-tool stdio` → `control_request{subtype:"can_use_tool", tool_name, input, permission_suggestions}`; host replies `control_response{behavior:"allow"|"deny"}` | [verified] — a denied Write was not executed |
| Model discovery | host `control_request{subtype:"initialize"}` → `models[]` (`default, opus, sonnet, fable, haiku, claude-*`) | [verified] |
| Session id / resume | `system/init.session_id`; `--session-id <uuid>`, `--resume <id>` | [verified] / [source] |
| Usage & quota | `rate_limit_event` (five-hour and seven-day utilization + reset); `result.usage`, `result.modelUsage[model].contextWindow` | [verified] |
| Context window | `modelUsage[…].contextWindow` (1,000,000 for `claude-haiku-5-5`), `maxOutputTokens` | [verified] |
| MCP injection | `--mcp-config <json>` + `--strict-mcp-config` | [source] (verified during implementation) |
| Tool restriction | `--tools`, `--allowedTools`, `--disallowedTools`, `--permission-mode`, `--add-dir` | [source] |
| Observation | Headless runs load the user's global MCP connectors and plugins unless `--strict-mcp-config` is given | [verified] |

### 3.2 Codex CLI 0.174.0 — `…\OpenAI\Codex\bin\codex.exe`

| Capability | Mechanism | Status |
|---|---|---|
| Protocol | `codex app-server` (JSON-RPC 2.0 over stdio, `jsonrpc` field omitted); TS bindings via `codex app-server generate-ts` (806 files) | [verified] |
| Auth status | `account/read` → `{account:{type:"chatgpt", planType:"plus"}}`; `codex login status` | [verified] |
| Login / logout | `account/login/start {type:"chatgpt"}` → `authUrl` (browser) or `{type:"chatgptDeviceCode"}`; `account/logout`; or `codex login` | [source] |
| Quota | `account/rateLimits/read` (5-hour and weekly windows, % used, reset time); `account/rateLimits/updated` notifications | [verified] |
| Models | `model/list` (`gpt-6.2-sol` default, …) | [verified] |
| Sessions | `thread/start {cwd, sandbox, approvalPolicy, developerInstructions, config, ephemeral}`, `thread/resume`, `thread/fork` | [verified] start |
| Turns / streaming | `turn/start`; `item/started`, `item/completed`, `item/agentMessage/delta`, `turn/completed`, `thread/tokenUsage/updated` | [verified] |
| Cancellation / steering | `turn/interrupt {threadId, turnId}`; `turn/steer` | [source] |
| Approvals | server→client `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`; decisions `accept`/`acceptForSession`/`decline`/`cancel` | [verified] — declined command was not run |
| Delegation attribution | `turn/start.parentTurnId` / `rootTurnId` | [source] |
| Native review | `review/start` | [source] |

### 3.3 Google — Gemini CLI / Antigravity CLI (not installed)

- Gemini CLI (`@google/gemini-cli` 0.72.1): headless `-p --output-format stream-json` (events `init, message,
  tool_use, tool_result, error, result`), `--resume`, `--session-id`, `--approval-mode`, ACP via **`gemini --acp`** [source].
- Google announced that Gemini CLI is replaced by **Antigravity CLI (`agy`)** for unpaid-tier and Google One users.
  `agy` supports `-p/--print` with `--output-format json|stream-json`, and **`agy acp`** (ACP stdio server). Sign-in is
  interactive in the browser from a normal `agy` session; credentials are stored in Windows Credential Manager under
  target `gemini:antigravity` (per AO's adapter). There is no non-interactive auth-status command [source].
- Integration: generic ACP driver with launch profiles for both; marked **unverified** in the UI until a real
  authenticated session has been exercised on the user's machine.

### 3.4 OpenCode (not installed)

`opencode acp` (ACP over stdio, protocol v1, private internal server), `opencode run --format json`, `opencode serve`
[source]. Integrated through the generic ACP driver; **unverified** until installed.

---

## 4. Authentication policy findings

Anthropic, *Claude Code — Legal and compliance* (https://code.claude.com/docs/en/legal-and-compliance), quoted verbatim:

> "**OAuth authentication** is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise
> subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications."

> "Developers building products or services that interact with Claude's capabilities, including those using the Agent
> SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit
> third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro,
> Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate
> Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow."

> "Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription…"

> "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK."

**Design consequences:**
1. The app launches the user's own, **unmodified** `claude` binary. It never reads, stores, copies or forwards Claude
   credentials or session tokens; sign-in always runs Anthropic's own flow (`claude auth login`) in a terminal.
2. The proprietary Claude Agent SDK and `claude-agent-acp` (which wraps it) are not used.
3. An optional API-key mode (key held in Windows Credential Manager, injected only into the Claude process environment)
   is available and off by default.
4. The documentation tells users that heavy automated multi-agent use may exceed "ordinary, individual usage" and that
   they are responsible for complying with each provider's current terms. Each user must sign in with their own account;
   the app never pays for, resells or intermediates usage.

The same principles apply to Codex (official `account/login/start` flow or `codex login`; the `chatgptAuthTokens`
login variant that injects tokens is never used) and to Google (interactive `agy`/`gemini` sign-in in a terminal).

---

## 5. Windows-specific findings

| Topic | Finding / decision |
|---|---|
| `.cmd` shims | npm-installed CLIs (`gemini.cmd`, `opencode.cmd`) cannot be spawned without a shell since Node's CVE-2024-27980 fix; use `cross-spawn`'s escaping or resolve the shim. Claude and Codex here are native `.exe`. |
| Process trees | Agent CLIs spawn shells and MCP servers; cancellation uses protocol-level interrupt first, then `taskkill /PID <pid> /T /F`. |
| Paths | The project directory itself contains spaces (`Alien Ai orchestration system`) — used as a live test case. All paths are passed as argv elements, never interpolated into shell strings. |
| Long paths | `git config core.longpaths true`; worktrees live under a short root (`%LOCALAPPDATA%\Murmuration\wt\<id>`). |
| Line endings | Repository normalized to LF via `.gitattributes`; diffs are computed by git, not by string comparison. |
| Shells | Codex executes commands through `powershell.exe` on Windows [verified]; Claude has `Bash` and `PowerShell` tools. Terminal profiles: PowerShell, Command Prompt, Git Bash, WSL. |
| WSL | Only the `docker-desktop` distribution exists here. WSL is an optional backend; Windows-side CLI sign-ins are not visible inside WSL (separate `$HOME`), so each environment is detected and authenticated separately. |
| Credentials | Windows Credential Manager via `@napi-rs/keyring` for the few secrets the app itself owns (optional API keys, custom tool tokens). Provider CLIs keep their own credentials. |
| Native modules | No compiler available: only `node-pty` (prebuilt N-API) and `@napi-rs/keyring` (prebuilt); SQLite comes from `node:sqlite`. |

---

## 6. Overlap analysis and build/reuse matrix

| Capability | AO | PAL | CLI-Anything | Decision |
|---|---|---|---|---|
| Desktop shell, layout, terminals | ✔ (Electron/React/xterm) | – | – | Re-implement on the same stack (Electron + React + xterm.js), original UI |
| Provider process control | ✔ (Go) | partial (one-shot) | – | Implement in TS: Claude stream-json driver, Codex app-server driver, generic ACP driver |
| Inter-agent communication | session-level MCP tools | `clink` (blocking) | – | **Implement**: typed message envelope + MCP tool server + router + task graph |
| Collaboration modes | orchestrator/workers, reviewer | consensus via APIs | – | **Implement** in a workflow engine (single, lead/workers, parallel, debate, consensus, review, automatic, custom) |
| Worktrees / git | ✔ | – | – | Implement via git CLI (patterns from AO) |
| Persistence | SQLite + CDC | file memory | – | `node:sqlite` + append-only event log + FTS5 memory |
| External app tooling | – | – | ✔ harness registry | Integrate registry data + isolated installs + tool registry |
| Secrets | provider-owned | env files | – | Windows Credential Manager for app-owned secrets only |

Avoided duplication: one orchestration engine (ours). PAL is not run alongside it; AO is not run alongside it; agents'
own subagent features stay internal to each provider and are not double-orchestrated.
