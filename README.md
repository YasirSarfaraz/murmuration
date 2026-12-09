<div align="center">

<img src="apps/desktop/build/icon-256.png" width="96" alt="Murmuration logo: a flock of dots moving as one" />

# Murmuration

**Your AI coding agents, working together as one team, on the subscriptions you already pay for.**

[![CI](https://github.com/YasirSarfaraz/murmuration/actions/workflows/ci.yml/badge.svg)](https://github.com/YasirSarfaraz/murmuration/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Platform: Windows](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078d4)
![Status: 0.1 preview](https://img.shields.io/badge/status-0.1%20preview-orange)
[![Good first issues](https://img.shields.io/github/issues/YasirSarfaraz/murmuration/good%20first%20issue?label=good%20first%20issues&color=7057ff)](https://github.com/YasirSarfaraz/murmuration/issues?q=is%3Aopen+label%3A%22good+first+issue%22)

</div>

A murmuration is a flock of starlings moving as one shape: no bird leads, each reacts to its neighbours. Murmuration
does that for AI coding agents. Claude Code, OpenAI Codex, Google's Antigravity CLI, OpenCode, Gemini CLI and any
[Agent Client Protocol](https://agentclientprotocol.com) agent share one session. Any of them can lead, and while it
works it can **ask another agent for help, hand off a task, or request an independent review**, all visible in one
timeline.

![The agent signal map: who is consulting, delegating to or reviewing whom](docs/images/signal-map.png)

## The problem it solves

If you use more than one AI coding agent today, you are the glue between them:

- **You copy and paste between terminals.** Claude Code is in one window, Codex in another. Asking one to check the
  other's work means copying diffs and explanations by hand, and the context gets lost on the way.
- **You get one model's blind spots.** A single agent reviews its own work. A second opinion from a different model
  catches different mistakes, but nobody has time to orchestrate that manually.
- **Your subscriptions sit in silos.** You may pay for Claude Pro, ChatGPT Plus and Google AI, yet each only works in
  its own tool. Tools that combine models usually want pay-per-token API keys instead, at extra cost.
- **Parallel agents step on each other.** Two agents editing the same files at once produce conflicts and
  half-applied changes.
- **Long sessions forget.** Every agent starts each hand-off without knowing what the others already decided.
- **Letting agents loose is risky.** Agents run commands with your account; one bad `git push --force` hurts.

## How Murmuration helps

- **One timeline, many agents.** Every message, tool call, hand-off, diff, test run and approval from every agent in
  one place, with a live **signal map** of who is talking to whom.
- **Real collaboration, not a chat relay.** Agents call each other through MCP tools (`ask_agent`, `delegate_task`,
  `request_review`). Answers are delivered back automatically, with loop, depth and budget limits.
- **Your existing subscriptions.** Each agent runs as its vendor's own CLI with its own official sign-in. No API keys
  are needed, and Murmuration never touches your credentials. Several accounts of the same agent are supported
  (never rotated automatically to dodge limits).
- **Ready-made ways to work together.** Lead & workers, Implement & review, Parallel (each agent in its own git
  worktree), Debate, Consensus (judged on evidence, not votes), and a visual builder for your own workflows. Runs
  survive a restart.
- **Shared memory.** Decisions, conventions, findings and test results are saved and handed to the next agent, with a
  rolling session digest and an optional agent-written summary.
- **You stay in control.** Per-agent permissions, approval cards for risky commands, merges and pushes, isolated
  worktrees, checkpoints and an audit log. Agent output is always treated as untrusted.

| | |
|---|---|
| ![Resuming a review workflow after the app was closed mid-run](docs/images/workflow-resume.png) | ![Shared memory: session digest, search and agent summaries](docs/images/memory.png) |
| Workflows resume after a restart without redoing finished steps | Shared memory and the session digest every helper receives |

## Supported agents

| Agent | Status | How it is driven |
|---|---|---|
| Claude Code (Anthropic) | ✅ verified live | `claude` stream-json, your Claude subscription |
| Codex (OpenAI) | ✅ verified live | `codex app-server`, your ChatGPT sign-in |
| Antigravity CLI (Google) | ✅ verified live | `agy acp` (Agent Client Protocol) |
| Gemini CLI (Google) | ⚠️ unverified, [help wanted](https://github.com/YasirSarfaraz/murmuration/issues?q=is%3Aopen+label%3Aprovider) | `gemini --acp` |
| OpenCode | ⚠️ unverified, [help wanted](https://github.com/YasirSarfaraz/murmuration/issues?q=is%3Aopen+label%3Aprovider) | `opencode acp` |
| Any ACP agent | unverified by definition | your command |
| Mock agent | built in | deterministic, no AI, for trying the app and for tests |

"Verified" means it passed the live acceptance tests against the real CLI; see [docs/STATUS.md](docs/STATUS.md).

## Get started

**Requirements:** Windows 10 or 11 (x64; ARM64 builds exist but are untested), Git for Windows, and at least one agent
CLI signed in the way its vendor documents (for example `claude auth login` or `codex login`).

```powershell
git clone https://github.com/YasirSarfaraz/murmuration.git
cd murmuration
npm install
npm run dev               # run the app
npm run package:win       # or build the installer and portable exe into release/<version>/
```

Then open **Agents** to check your sign-ins, **add a project** folder, and start a **New session**. To try it without
using any quota, enable the **Mock Agent**. Details: [docs/INSTALL.md](docs/INSTALL.md) and
[docs/PROVIDERS.md](docs/PROVIDERS.md).

## Contributing

Contributions are very welcome, from a first issue to a whole new agent driver:

- Start with an issue labelled [**good first issue**](https://github.com/YasirSarfaraz/murmuration/issues?q=is%3Aopen+label%3A%22good+first+issue%22)
  or [**help wanted**](https://github.com/YasirSarfaraz/murmuration/issues?q=is%3Aopen+label%3A%22help+wanted%22).
- Have Gemini CLI or OpenCode installed? An [agent compatibility report](https://github.com/YasirSarfaraz/murmuration/issues/new?template=agent_report.yml)
  is one of the most useful things you can contribute.
- Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and the project rules.

```powershell
npm run typecheck   # types
npm test            # unit + integration (mock agents and fake CLIs, no AI usage)
npm run test:e2e    # the real Electron app via Playwright, with an accessibility scan
```

## Documentation

| Document | Contents |
|---|---|
| [INSTALL](docs/INSTALL.md) | Requirements, installer vs portable, SmartScreen, data locations, uninstalling |
| [PROVIDERS](docs/PROVIDERS.md) | Signing in to each agent, what is verified, several accounts, images, optional API keys, WSL |
| [WORKFLOWS](docs/WORKFLOWS.md) | Collaboration modes and custom workflows |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Processes, modules, protocols, the communication engine |
| [SECURITY](docs/SECURITY.md) | Threat model, credentials, permissions, isolation, tool safety |
| [DESIGN](docs/DESIGN.md) | Design system, motion, the signal map, accessibility rules |
| [DEVELOPER_GUIDE](docs/DEVELOPER_GUIDE.md) · [ADAPTER_GUIDE](docs/ADAPTER_GUIDE.md) | Working on the code; adding a new agent |
| [STATUS](docs/STATUS.md) · [KNOWN_LIMITATIONS](docs/KNOWN_LIMITATIONS.md) · [ROADMAP](docs/ROADMAP.md) | What is verified (with evidence), what is not, what is next |

## Principles

- **Official authentication only.** Each agent signs in through its vendor's own flow. Murmuration never reads, copies
  or forwards agent credentials, never extracts browser cookies, and never works around subscription limits.
- **No simulated capabilities.** If an agent cannot do something, the UI says so.
- **You stay in control.** Risky actions, merges and pushes need your approval.
- **Local-first.** Sessions, memory and logs stay on your machine. There is no telemetry.

## License

[Apache License 2.0](LICENSE). Third-party components and their licenses are listed in
[docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md). The agent CLIs are separate products of their vendors,
installed and licensed by you; Murmuration is not affiliated with Anthropic, OpenAI or Google.
