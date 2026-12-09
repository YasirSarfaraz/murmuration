# Roadmap

Ordered by expected value. Each item names the evidence needed before it can be called done.

## Done in v0.1.0

Items from the previous roadmap that are now built and tested (evidence in [STATUS.md](STATUS.md)):

- Antigravity verified live as the primary agent calling the collaboration tools, resuming its session after a
  restart, and receiving images.
- Workflow runs persisted in the database, resumable after a restart from a banner in the session (finished steps are
  reused), and stopped cleanly at step boundaries.
- Memory panel: browse, search, filter by kind, pin, delete and add memories; see how many hand-offs used each one.
- Rolling session digest, used in hand-offs as "Session so far", with progressive disclosure for agents
  (`memory_search` returns a compact index, `memory_get` the full entry, `session_digest` the digest).
- External MCP servers in the tool registry: stdio or HTTP, secrets in Windows Credential Manager, validated, tools
  enabled one by one, calls approved and audited.
- The superpowers skill pack, attached per session to Claude Code (`--plugin-dir`) and Codex (skill roots), without
  touching the user's global agent configuration.
- Image inputs for providers that support them, verified live with Claude Code and Codex.
- Usage page (agent turns, agent time, reported tokens and cost, per provider and account, per day).
- Session export to Markdown or HTML, secrets redacted.
- Automated accessibility audit in the E2E suite, keyboard-reachable scroll regions, tab semantics.
- New: multiple accounts per provider (where the CLI supports a separate home), and the agent signal map.
- HTTP MCP servers with secret headers, and OAuth sign-in to remote MCP servers (MCP authorization flow).
- Interrupted workflow steps continue from their partial work after a restart.
- Agent-written session summary on request; Claude quota kept across restarts.
- 77 of 79 CLI-Anything entries installable (third-party repositories pinned at install time); uv installable from
  the Tools page.
- Virtualized diffs in Code review (any length up to 32 MB, with a notice beyond).
- Windows ARM64 build (produced; not run on ARM hardware).

## Next

1. **Verify Gemini CLI and OpenCode live**, including their account isolation. *Needs: both CLIs installed and signed
   in on the test machine. Evidence: live acceptance scenarios like the Claude ↔ Codex ones, and the account isolation
   test.*
2. **Run the ARM64 build on Windows on ARM hardware.** *Evidence: the E2E suite passing on an ARM64 machine.*
3. **WSL agents.** *Needs: a Linux distribution in WSL with an agent installed and signed in.*
4. **Code signing.** *Needs: a code-signing certificate. Evidence: a signed installer that SmartScreen accepts.*

## Later

- **Auto-update** over an opt-in channel (after signing).
- **ARM64 Windows**, then macOS and Linux builds (terminal and credential layers need per-OS work; build machines or CI
  runners per target).
- **Manual screen-reader review** (NVDA, Narrator) of the timeline, approvals and workflow builder.
- **Optional model-written digest** for very long sessions, run on the user's own subscription and only when they turn
  it on.
- **Localization.**
