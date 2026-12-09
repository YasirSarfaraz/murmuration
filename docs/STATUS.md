# Status: v0.1.0 (2026-12-09)

Everything below was run on the development machine (Windows 11, Node 24, Electron 45.6.1) unless marked otherwise.
Limitations are listed in [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md).

## Evidence

| Check | Result |
|---|---|
| `npm run typecheck` (shared, engine incl. tests, desktop) | passes |
| `npm test`: unit and integration (13 files) | **93/93 pass** (17 live tests skipped unless `ALIEN_LIVE_TESTS=1`): redaction, policy, Windows process handling, per-profile secret scoping, drivers against fake Claude/Codex/ACP CLIs (including image inputs and the skill pack), engine integration (consultation, async inbox, depth limit, deadlock cycle, approvals, cancellation, worktree delegation + approved merge, restart recovery, image attachments, export, usage), all workflow modes, workflow runs that survive a restart and stop cleanly at step boundaries, multiple accounts per provider, the memory digest and progressive disclosure, the tool registry including external MCP servers over stdio and HTTP with secret headers and OAuth sign-in (plain http only for localhost), catalog pins resolved at install time, interrupted workflow steps that continue from partial work, agent-written session summaries, quota kept across restarts, bounded process output, the MCP stdio bridge, motion curves |
| `npm run test:e2e`: real Electron app, mock agents | **8/8 pass**: dashboard, agents, ConPTY terminal round-trip, Credential Manager in use, a multi-agent session with a real `ask_agent` consultation, Agent traffic and the signal map, an approval denied in the UI, persistence across restart, the workflow builder, review mode, the tool registry, a second account of a provider working alongside the first, the memory panel and session digest, the Usage page, an MCP server added and enabled through the UI, an image attached to a message, Markdown export, a review run resumed from the banner after the app was closed mid-run, and an **axe-core accessibility scan** (WCAG 2 A/AA, no serious or critical violations on any main page, in the dark and the light theme) |
| Same E2E suite against the **packaged** `release/0.1.0/win-unpacked/Murmuration.exe` | **8/8 pass** |
| Live acceptance with real CLIs (`npm run test:live`), full run on the final code (2026-12-09, 226 s) | **11/11 pass** (the 6 OpenCode / Gemini CLI tests skip until those CLIs are installed and signed in): Claude primary → Codex consult (28 s), Claude primary → Antigravity review (34 s), Antigravity primary → Claude consult (48 s), Codex primary → Claude consult (39 s), each with tests green; account isolation with the real Claude and Codex CLIs; skill pack attached to both; image inputs (Claude Code, Codex and Antigravity each answered "red" for a solid-red test image); Antigravity ACP handshake; Antigravity session resume after an engine restart (same native session, code word recalled) |
| Packaging (`npm run package:win`, `npm run package:win:arm64`) | x64: `Murmuration-Setup-0.1.0-x64.exe` (113.3 MB) and `Murmuration-0.1.0-portable-x64.exe` (101.5 MB); ARM64: `Murmuration-Setup-0.1.0-arm64.exe` (107.6 MB) and `Murmuration-0.1.0-portable-arm64.exe` (96.5 MB), binaries checked to be ARM64, not run on ARM hardware. SHA-256 values in [the artifacts section](#artifacts) |

All live tests above ran on the final code. After the app was renamed (the agents' tool server is now called `murmur`), the four collaboration scenarios were run again and passed.

### The mandatory acceptance scenario

Automated in `packages/engine/test/live/acceptance.live.test.ts`, run against the user's signed-in CLIs:

1. The engine detects Claude Code and Codex (installed, authenticated) and Antigravity.
2. A temporary git repository with a small codebase and a failing test.
3. A Lead & workers session: Claude primary, with Codex (or Antigravity) as a participant.
4. Claude inspects the repository and edits the code itself.
5. Claude calls `ask_agent` (MCP, after loading the lazily-advertised `murmur` tools). The helper receives a structured
   hand-off with project context and answers. Antigravity, for example, read the files and ran `npm test` with an
   approval before answering.
6. The answer is delivered back to Claude automatically; Claude incorporates it in its final answer.
7. Tests run green in the repository (approvals auto-granted by the harness only inside the scratch repository; pushes
   are denied).
8. The full collaboration history is in the session timeline (saved with `ALIEN_LIVE_OUT`). Restart persistence is
   covered by the integration and E2E tests.
9. The reverse runs pass too: Codex primary with Claude supporting, and Antigravity primary with Claude supporting.

The live timelines show real collaboration: tool calls, hand-offs and answers produced by the agents, not scripted
conversations.

## Milestones

| Milestone | State |
|---|---|
| M1 Foundation, providers, single-agent chat | done |
| M2 Primary agent, cross-provider communication, delegation | done (verified live) |
| M3 Parallel execution, worktrees, review, tasks, permissions | done |
| M4 Debate, consensus, memory, recovery, custom workflows, more providers | done: rolling session digest, memory panel, workflow runs persisted and resumable after a restart |
| M5 Tool registry, CLI-Anything, observability, security | done: external MCP servers as registry sources, the superpowers skill pack (per session), Usage page, session export |
| M6 Testing, Windows validation, docs, packaging | done (unsigned builds; the installer's install/uninstall flow was not run on this machine) |
| Added in this release | multiple accounts per provider, image inputs, the agent signal map, automated accessibility audit |

## Provider verification

| Provider | State | Evidence |
|---|---|---|
| Claude Code | verified | live: primary and consultant; extra accounts isolated (`CLAUDE_CONFIG_DIR`); skill pack attached |
| Codex | verified | live: primary and consultant, quota windows; extra accounts isolated (`CODEX_HOME`); skill pack attached |
| Antigravity CLI | verified | live: primary (calls `ask_agent`), consultant and reviewer, handshake, models, usage, session resume after a restart, image inputs; one account only |
| Gemini CLI | unverified | not installed on the development machine |
| OpenCode | unverified | not installed on the development machine |
| Mock agent | verified | automated tests |

## Artifacts

| File | Size | SHA-256 |
|---|---|---|
| `release/0.1.0/Murmuration-Setup-0.1.0-x64.exe` | 113.3 MB | `1292db4110b799120f1148b03cc278c971099251dadeaf2d79265e80fb52c93f` |
| `release/0.1.0/Murmuration-0.1.0-portable-x64.exe` | 101.5 MB | `02e9ef47d76b9f33576861c6adf9f28ed82f5940a030aba73c9cfad2b240765c` |
| `release/0.1.0/Murmuration-Setup-0.1.0-arm64.exe` | 107.6 MB | `8ba990089e0789d24f7c06cc54c9f6afe3e2d93e9899074e389967c7182aeb15` |
| `release/0.1.0/Murmuration-0.1.0-portable-arm64.exe` | 96.5 MB | `6d2f676ee5dfeb665cb277d28648335b9faeb0e9746097680d8f9f6dd9dcfeb4` |

All four are unsigned. Rebuilding produces new hashes, so always compare against the output of your own `npm run package:win`.

## Screenshots

`tests/e2e/.artifacts/screenshots/`: dashboard (dark and light), agents, session, agent traffic, approval, code
review, workflow builder, review mode, tools, accounts, signal map, memory panel, usage, MCP server, image message and
workflow resume. They are regenerated by every E2E run.
