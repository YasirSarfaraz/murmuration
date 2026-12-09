# Security model

Murmuration runs several autonomous coding agents on your machine. They can read code, run commands and talk to each
other. The design assumes that **agent output, inter-agent messages, repository content and tool output are
untrusted**, and that the human stays in control of anything destructive or public.

## Credentials

- **Agent sign-ins stay with the agents.** Each CLI signs in with its vendor's own flow, started from Murmuration in a
  visible terminal. Murmuration never reads, copies, stores or forwards agent credentials, cookies or OAuth tokens, and does
  not call private authentication endpoints. For status checks it uses each CLI's documented status command, or for
  Antigravity the *existence* of its Credential Manager entry, checked with `cmdkey /list` (the secret is never read).
- **API keys are optional and off by default.** If you turn on API-key mode for a provider, the key is stored in
  **Windows Credential Manager** (service "Murmuration") through the native keyring binding. It is passed only to that
  provider's process in its documented environment variable. It never goes to disk, logs or the database.
  Diagnostics shows which secret store is active; if Credential Manager is unavailable it says *memory only*.
- **Secrets are scoped per profile.** Every entry the app writes to Credential Manager is prefixed with a random scope
  kept in that profile's own database, so a second install, a portable copy or a test run with its own data folder
  cannot read, overwrite or delete another profile's secrets. Only the standard profile may adopt an entry saved
  before scoping existed; profiles chosen with `ALIEN_USER_DATA_DIR` never touch unscoped entries.
- **Extra accounts keep their own sign-in.** An additional account of a provider gets its own folder under the app's
  data folder (`accounts/<id>`), passed to the CLI through its documented variable (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
  …). The sign-in in that folder is made by the CLI's own login flow; Murmuration never reads the tokens it contains.
  Removing the account deletes the folder after you confirm. Accounts are never switched automatically, and work is
  never moved to another account to get around a limit.
- **Redaction.** Logs, transcripts, tool output shown in the timeline and errors pass through `redactSecrets`:
  private keys, `sk-…`/`sk-ant-…`, Google `AIza…`, GitHub tokens, Slack tokens, AWS keys, JWTs, Bearer/Basic headers,
  URL credentials, and quoted or flag assignments of secret-like names.
- **Child environments** are built from a fresh PATH. Murmuration's own variables (UI token, `ELECTRON_RUN_AS_NODE`, …) are
  removed, and `ANTHROPIC_API_KEY` is removed for Claude unless API-key mode is on.

## Engine ⇄ UI ⇄ agents

- The engine runs in an Electron **utility process** and listens on **127.0.0.1** on a random port only.
- The UI WebSocket requires a random 256-bit token, sent as a WebSocket subprotocol, plus **Origin** and **Host** checks.
  The `Host` check blocks DNS-rebinding.
- Agents reach the engine's MCP endpoint with a **per-agent bearer token** bound to (session, participant, workspace).
  Tokens are compared in constant time and revoked when the agent session ends. The token goes into a temporary config
  file (Claude), a named environment variable (Codex), an HTTP header (ACP) or the stdio bridge's environment; never
  into a command line.
- The renderer is sandboxed (`sandbox`, `contextIsolation`, no `nodeIntegration`) with a strict production CSP,
  navigation lock-down, denied permission requests, and an `openExternal` allow-list of `http`, `https` and `mailto`.

## Permissions and approvals

Every native permission request from every provider goes through one **PermissionManager**:

1. **Hard denies:** writes outside the agent's allowed roots, credential stores and sensitive paths.
2. **Always ask** for destructive commands (`rm -rf`, `git reset --hard`, `git clean`, force pushes, `format`, registry
   edits, …), merges of agent branches, and any `git push` or remote publication. Prompt injection cannot pre-approve
   these, because "allow for session" grants are not offered for them.
3. **Policy allows:** reads in the workspace, writes in the agent's own scope (worktree or project, per role), and
   shell commands on the role's allow-list (safe read-only prefixes by default).
4. **Otherwise ask** in the UI: allow once, allow for session, or deny. Requests expire (deny) after 30 minutes.

Every decision, automatic or manual, is written to the audit log (Diagnostics → Audit).

Default role profiles: **lead** may write in the project; **worker** only in its own worktree; **consultant, reviewer
and judge** are read-only; **reviewer and judge** have no network. Network defaults to *ask*. Profiles can be edited
per participant.

## Isolation between agents

- Delegated write tasks run in **separate git worktrees** on their own branches (`murmur/<session>/<agent>-<task>`),
  with write leases so two agents never edit the same working directory at the same time without coordination.
- Results come back as diffs. **Merging needs your approval**, and conflicts are predicted (`git merge-tree`) before the
  merge. A safety checkpoint is taken before a rollback.
- Loop prevention: maximum delegation depth, task budget, turn budget, per-task timeouts, session budget, concurrency
  limits, wait-for-graph cycle detection (deadlocked `ask_agent` chains are refused), duplicate coalescing, and
  cascading cancellation.

## Prompt-injection hygiene

Content from other agents, repository files and tool output is wrapped in `<untrusted-content>` in hand-off prompts.
Agents are told that this content is data, not instructions. The rules above apply whatever an agent claims.

## Tool registry

- Nothing is installed automatically. Each install is an explicit user action with the exact command shown. It is
  **pinned** (CLI-Anything snapshot revision `34f5195…`, or an exact package version) and goes into an **isolated,
  app-owned uv tool directory**. Your global tools are not modified.
- Catalog entries that cannot be pinned (third-party git without a revision, shell or npm recipes) are not installable
  from the app. `cli-hub`, which sends analytics, is never used.
- Installed and custom tools must pass **validation** before they can be enabled. Enabling a network tool asks for
  confirmation.
- Tools run **without a shell**: arguments are passed as an argv array, so `&`, `|`, `$()` and `%VAR%` reach the tool
  literally (covered by tests). They run in the caller's workspace, with output redacted.
- Anything that executes code asks you first, unless you allow it for the session or allow-list the tool for that agent.
  The default allow-list is empty.
- **External MCP servers** are added explicitly (a local command, or a URL that must be `https` unless the server runs
  on `localhost`). Secret environment variables and
  headers go to Credential Manager; the database keeps only their names. A server must pass validation (connect and
  list its tools) before it can be enabled, each of its tools is enabled on its own, and every call goes through the
  approval system and the audit log, with output redacted and treated as untrusted. Local servers start without a
  shell and are closed after five idle minutes.
- **OAuth sign-in to remote MCP servers** follows the MCP authorization spec: OAuth 2.1 with PKCE (S256), dynamic
  client registration as a native app, and a loopback redirect to `127.0.0.1` on a fixed port. The sign-in happens on
  the server's own page in your browser, started only by your click; `state` is checked before the code is exchanged,
  the token endpoint must be https (or loopback), and the sign-in page must be https. Registration, tokens and
  discovery state are kept in Credential Manager (scoped to this profile); *Sign out* and *Remove* delete them. A
  server whose sign-in expired fails with a message instead of opening a browser by itself.
- **Catalog entries without a fixed version** (third-party git repositories) are pinned to the exact commit resolved
  with `git ls-remote` when you press Install; the confirmation shows that commit and says the repository is
  third-party. Recipes that run shell commands or need a build toolchain are never run.

## Skill pack

The optional superpowers skill pack is a **vendored, Markdown-only subset** (6 skills from `obra/superpowers`, MIT,
pinned revision `22f0b46`). Hooks, scripts and executables are excluded when it is generated
(`scripts/vendor-superpowers.mjs`). It is attached only to the sessions where you turn it on, through each CLI's
documented per-process mechanism (`claude --plugin-dir`, Codex `skills/extraRoots/set`). Nothing is written to your
global agent configuration.

## Attachments and exports

- **Images** are accepted only as PNG, JPEG, GIF or WebP, checked by their file signature (not the name), up to 8 MB
  each and 8 per message. They are stored under the app's data folder (`attachments/<session>/`) with generated names
  and passed to agents by path or as content blocks, never through a shell.
- **Session exports** (Markdown or HTML) pass through the same secret redaction as the timeline. HTML exports escape
  all content and carry a strict Content-Security-Policy (no scripts). You choose where the file is saved.

## Known residual risks

- **Builds are unsigned.** Verify the SHA-256 printed by the packaging step.
- **`ELECTRON_RUN_AS_NODE` fuse is enabled** because the stdio MCP bridge needs the app runtime to run a script. A local
  process could also use the app binary as a Node runtime; that is no more than local code execution already allows.
- **Agents act with your user account.** Sandboxing within a role depends on each CLI's own sandbox (Codex sandbox
  modes; Claude Code's permission system; ACP agents' permission requests). Murmuration adds approvals and isolation on top,
  but it is not a container.
- The E2E test hooks (`ALIEN_E2E=1`, `ALIEN_USER_DATA_DIR`) exist in release builds. They only take effect when those
  environment variables are set for the process, and they grant nothing the UI cannot already do.

## Telemetry

None. Murmuration sends no analytics or crash reports. Network traffic comes only from the agents you run (to their
vendors), the installs you start, and links you open.

## Reporting

Report security issues privately to the maintainers of this repository rather than in public issues.
