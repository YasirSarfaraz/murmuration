# Agent providers: sign-in, capabilities and limitations

Murmuration drives each agent through **the vendor's own, unmodified CLI** and that CLI's own supported sign-in. It never
asks for, reads, stores or forwards your agent passwords, OAuth tokens or cookies. The *Sign in* and *Sign out* buttons
on the Agents page run the CLI's own login command in a visible terminal. You complete the vendor's flow; the app only
re-checks the status afterwards.

Verification states shown on the Agents page:

| Badge | Meaning |
|---|---|
| **verified** | Exercised end-to-end against the real CLI with a real subscription (live acceptance tests, December 2026). |
| **partly verified** | Some roles or features were verified live; the tooltip lists which. |
| **unverified** | Implemented against the vendor's documented protocol but not yet run against the real CLI. Use with care. |

## Claude Code (Anthropic): verified

| | |
|---|---|
| Install | `npm install -g @anthropic-ai/claude-code`, or Anthropic's native installer |
| Sign in | `claude auth login` (Agents → Sign in). Uses your Claude subscription. |
| How it is driven | `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`. Approvals are answered by Murmuration's permission system; the collaboration MCP server is passed through a temporary `--mcp-config` file (the token never appears on the command line). |
| Status / models | `claude auth status` (JSON); models from the CLI's own initialize handshake (no prompt sent) |
| Usage | Rate-limit events and context window after the first run (Claude Code exposes no quota query); the last reported windows are kept across restarts until they reset |
| Verified | Primary and consultant (Claude ↔ Codex both directions, Claude ↔ Antigravity), streaming, approvals, MCP tools, test runs, extra accounts (`CLAUDE_CONFIG_DIR`), the skill pack (`--plugin-dir`) |
| Images | Sent as image content blocks; verified live (the real CLI named the color of an attached test image) |

Anthropic's terms do not allow third-party products to route Claude subscription credentials. Murmuration complies:
it never touches the credentials and only runs your locally installed `claude` exactly as you would.
`ANTHROPIC_API_KEY` is removed from the child environment unless you explicitly enable API-key mode for Claude.

## Codex (OpenAI): verified

| | |
|---|---|
| Install | `npm install -g @openai/codex`, or OpenAI's Windows installer |
| Sign in | `codex login` (opens the ChatGPT sign-in in your browser) |
| How it is driven | `codex app-server` (official JSON-RPC protocol): threads, turns, interrupts, approvals (`requestApproval`, MCP tool `elicitation`) |
| Status / models / usage | `account/read`, `model/list`, `account/rateLimits/read` (5-hour and weekly windows) |
| Verified | Primary and consultant (Codex ↔ Claude), streaming, approvals including MCP elicitation, quota windows, test runs, extra accounts (`CODEX_HOME`), the skill pack (`skills/extraRoots/set`, per process) |
| Images | Sent as `localImage` inputs; verified live (the real CLI named the color of an attached test image) |

## Antigravity CLI (Google): verified

| | |
|---|---|
| Install | Google's installer (see <https://antigravity.google/docs/cli>); the binary is `agy` (`%LOCALAPPDATA%\agy\bin\agy.exe`) |
| Sign in | `agy acp --login` (Google sign-in in your browser) |
| How it is driven | Agent Client Protocol: `agy acp` |
| Status | No non-interactive status command exists. Murmuration checks that the Credential Manager entry `gemini:antigravity` exists (with `cmdkey /list`, never reading the secret) and that `agy usage` succeeds. |
| Models / usage | `agy models`; `agy usage` (weekly limit remaining) |
| Verified | Detection, sign-in probe, models, usage, ACP handshake; as primary it called `ask_agent` to consult Claude and used the answer (live, 47 s); as reviewer it read files and ran tests with approvals |
| Also verified | Resuming its own session after an engine restart (`session/load`, same native session, earlier context recalled); image inputs (it named the color of an attached test image) |
| Accounts | One per Windows user: the sign-in lives in one fixed Credential Manager entry and the CLI has no profile option |

If Antigravity does not support HTTP MCP servers, it receives the collaboration tools through Murmuration's stdio bridge
(`alien-mcp-stdio-bridge.cjs`, run with the app's own runtime; the token is passed in its environment only).

## Gemini CLI (Google): unverified

Driven through ACP (`gemini --acp`). Sign in by starting `gemini` once and choosing *Sign in with Google* (Agents →
Sign in opens it in a terminal). Not tested against the real CLI by this project. Extra accounts use
`GEMINI_CLI_HOME` (from Google's documentation; isolation unverified).

## OpenCode: unverified

Driven through ACP (`opencode acp`). Sign in with `opencode auth login`. Not tested against the real CLI by this project.
Extra accounts use their own `XDG_DATA_HOME` and `XDG_CONFIG_HOME` (isolation unverified).

## Custom ACP agents: unverified by definition

*Agents → Add custom agent* registers any command that speaks the Agent Client Protocol (for example Qwen Code,
GitHub Copilot CLI or Cursor's agent, if they offer ACP). Give the command, its arguments and an optional login command.
Custom agents are labelled unverified.

## Several accounts of one provider

If you have more than one subscription for the same agent (for example a personal and a work Claude account), add the
extra ones under *Agents → (provider) → Accounts → Add account*. Each account:

- runs the same CLI with its **own home folder** (`<data folder>/accounts/<id>`), set through the CLI's documented
  variable: `CLAUDE_CONFIG_DIR` for Claude Code and `CODEX_HOME` for Codex (both verified live), `GEMINI_CLI_HOME` for
  Gemini CLI and the XDG folders for OpenCode (unverified);
- starts **signed out**. *Sign in* opens the CLI's own login in a terminal that uses that folder, so you complete the
  vendor's sign-in for that account exactly as you would by hand;
- appears as its **own agent** (for example "Claude Code · Work") that you add to sessions like any other, with its own
  sign-in state and quota where the provider reports it.

Removing an account deletes its folder (after confirmation). The default sign-in of the CLI is never touched.

Murmuration does **not** rotate between accounts or move work to another account when one reaches its limit: each
account is used only where you put it. Check that your provider's terms allow you to hold and use several accounts.

**Antigravity CLI cannot have more than one account per Windows user**: it stores its sign-in in one fixed Credential
Manager entry and has no profile option. The Agents page shows this.

## Images

Paste, drop or attach PNG, JPEG, GIF or WebP images (up to 8 per message, 8 MB each) in the composer. They are checked
by their file signature, stored under the app's data folder, shown in the timeline and handed to the agent that
receives the message, if it supports images: Claude Code and Codex, ACP agents that advertise image support, and the
mock agent. For other agents the attach button is disabled and says why.

## Mock agent (built-in)

A deterministic test agent that uses no AI model. It is disabled by default; enable it on the Agents page to try the UI
without using quota. Its quota window is labelled *simulated*.

## Optional API keys (off by default)

Each provider can be switched to **API-key mode** in its settings dialog. This is an optional integration for people
who want pay-as-you-go API usage. It is never enabled by default. A key you enter is stored in **Windows Credential
Manager** (service "Murmuration", under this profile's own scope) and passed only to that provider's process as its
documented environment variable. It is never written to disk, logs or the database. Removing the key deletes it from
Credential Manager.

## WSL

Agents run as Windows processes. Sign-ins made inside WSL are **not** visible to Windows CLIs, and vice versa. Sign in
on the side where the agent runs. A WSL terminal profile is available in Terminals. Running an agent inside WSL as a
custom ACP agent (for example command `wsl.exe`, arguments `-e opencode acp`) is possible in principle but untested.

## What "quota" means in the UI

Only figures that the provider reports through a supported mechanism are shown: Codex rate-limit windows, Antigravity's
weekly remaining percentage, and Claude's rate-limit events and context window from runs. When a provider reports
nothing, the UI says *Not exposed by this provider*. Nothing is estimated or simulated, and Murmuration does not try to work
around limits.
