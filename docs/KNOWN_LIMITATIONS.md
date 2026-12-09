# Known limitations (v0.1.0)

Honest list of what does not work yet or has not been verified. See [STATUS.md](STATUS.md) for what has.

Some items below are limits of the vendors' tools, not of Murmuration. Working around them would mean reading or swapping
another product's credentials, or querying private endpoints, which this project does not do.

## Providers

- **Gemini CLI and OpenCode are unverified.** Their manifests follow the documented ACP entry points (`gemini --acp`,
  `opencode acp`), but they were not installed on the development machine. Verifying them needs the CLIs installed and
  signed in, then `npm run test:live`; their live tests are written and skip until then.
- **Custom ACP agents** are unverified by definition.
- **Claude Code quota before the first run** *(vendor limit)*: Claude Code reports rate limits only after its first
  reply in a session; it has no command to query them. Murmuration keeps the last reported figures across restarts,
  labelled with when they were reported, until their windows reset. A brand-new install shows Claude's quota after its
  first run.
- **Antigravity sign-in status** *(vendor limit)* is inferred from its Credential Manager entry and a successful
  `agy usage` call, because the CLI has no status command (checked again with version 1.5.27).
- **Image inputs** are verified live with Claude Code, Codex and Antigravity. Other ACP agents receive images only when
  they advertise image support; otherwise the image is not sent and the timeline says so.
- **WSL:** agents run as Windows processes. Running an agent inside WSL as a custom ACP agent is untested: the
  development machine has no Linux distribution with an agent installed. Sign-ins are not shared between Windows and
  WSL.

## Multiple accounts

- **Claude Code and Codex**: extra accounts are verified live (each gets its own `CLAUDE_CONFIG_DIR` / `CODEX_HOME`,
  starts signed out, and does not affect the default sign-in).
- **Gemini CLI** (`GEMINI_CLI_HOME`) and **OpenCode** (`XDG_DATA_HOME` / `XDG_CONFIG_HOME`): implemented from the
  vendors' documentation, **isolation unverified**; the Agents page says so.
- **Antigravity CLI: one account only** *(vendor limit)*. It keeps its sign-in in one fixed Windows Credential Manager
  entry and has no profile or config-folder option (checked again with version 1.5.27). A second account would need
  Murmuration to read and swap that entry, which it will not do. The app shows this instead of pretending.
- Accounts are used only where you put them. Murmuration never switches accounts automatically, and does not move work to
  another account when one reaches a limit.

## Collaboration

- **Resuming an interrupted workflow step continues it, it does not undo it.** Finished steps are reused; the step
  that was cut short is given its partial output and asked to continue from the current state of the workspace. If the
  app was killed before the agent reported anything, the step continues from the workspace alone.
- **The session digest is automatic and deterministic.** An agent-written summary is available on request (Memory →
  *Ask the lead to summarize*, one agent turn); it is never written automatically.
- **Consensus and Review verdicts** rely on the agents ending with the requested `VERDICT:` line. A missing verdict
  counts as "not approved" (reported as `UNKNOWN`) and never as approval.

## Tools

- **External MCP servers:** stdio and HTTP servers (secret headers, and OAuth sign-in with the MCP authorization flow)
  are covered by automated tests against local servers. No public remote MCP server was used in the tests.
- **The superpowers skill pack** is a vetted subset (6 skills, Markdown only; no hooks or scripts). It attaches to
  Claude Code and Codex sessions; ACP agents have no skill mechanism, so they do not receive it.
- **CLI-Anything:** 77 of the 79 catalog entries can be installed. Seven of those come from third-party repositories
  without a fixed version: Murmuration pins them to the commit current at install time and shows it before installing.
  Two entries stay blocked because their recipes run shell commands or need a Rust build (`sketch`, `clibrowser`).
  Whether a harness uses the network is inferred from its description and labelled as unverified.
- Installing curated or CLI-Anything tools needs **uv**. If it is missing, the Tools page offers to install it with
  winget (in a visible terminal, after you confirm).

## Platform and packaging

- **Windows x64 and ARM64.** The ARM64 build (`npm run package:win:arm64`) is produced and its binaries checked to be
  ARM64, but it has **not been run on ARM hardware**. macOS and Linux builds need those operating systems (or CI
  runners) and per-OS work on the terminal and credential layers.
- **Unsigned builds**, so SmartScreen warns on first start. Signing needs a code-signing certificate: electron-builder
  signs automatically when `WIN_CSC_LINK` (or `CSC_LINK`) and `WIN_CSC_KEY_PASSWORD` (or `CSC_KEY_PASSWORD`) are set
  before packaging (see DEVELOPER_GUIDE.md).
- **No auto-update.** It needs signed releases and a publishing channel, which this project does not have yet.
- **The NSIS install/uninstall flow was not run automatically** on the development machine, to avoid changing that
  machine (shortcuts, uninstall registry entry). The unpacked app the installer contains passed the full E2E suite. To
  check the installer yourself: `Murmuration-Setup-0.1.0-x64.exe /S /D=C:\Temp\Murmuration-test`, start
  `C:\Temp\Murmuration-test\Murmuration.exe`, then run `C:\Temp\Murmuration-test\Uninstall Murmuration.exe /S`.
- The `ELECTRON_RUN_AS_NODE` fuse stays enabled because the stdio MCP bridge needs it (see SECURITY.md).

## UI

- **Accessibility:** an automated axe-core scan (WCAG 2 A and AA) runs in the E2E suite in both themes and fails on
  any serious or critical violation. It does not replace a manual screen-reader review, which has not been done.
- The UI is English only.
- Diffs larger than 32 MB are cut at that size in Code review, with a notice; smaller diffs of any length are shown in
  full (long files are virtualized).
