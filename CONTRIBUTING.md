# Contributing to Murmuration

Thanks for helping. Murmuration is a desktop app where AI coding agents (Claude Code, Codex, Antigravity, OpenCode,
Gemini CLI and any ACP agent) work together in one session, using the subscriptions people already have. Every change
should keep it **honest** (no simulated capabilities), **safe** (agents are untrusted) and **official** (each agent
signs in only through its vendor's own flow).

New here? Look for issues labelled [`good first issue`](../../issues?q=is%3Aopen+label%3A%22good+first+issue%22) or
[`help wanted`](../../issues?q=is%3Aopen+label%3A%22help+wanted%22).

## Set up

Requirements: Windows 10/11, **Node.js 24**, **Git for Windows**. Agent CLIs are optional: the built-in mock agent lets you
work on almost everything without any subscription.

```powershell
git clone https://github.com/YasirSarfaraz/murmuration.git
cd murmuration
npm install
npm run dev        # the app with hot reload
```

In the app, enable **Mock Agent** on the Agents page to try sessions without using any quota.

## Before you open a pull request

```powershell
npm run typecheck  # shared, engine (with tests) and desktop
npm test           # unit + integration tests, mock agents and fake CLIs, no AI usage
npm run test:e2e   # builds, then drives the real Electron app with Playwright (includes an accessibility scan)
```

All three must pass. CI runs the first two on every pull request.

Live tests against real, signed-in CLIs are opt-in and use a little of your own quota:
`$env:ALIEN_LIVE_TESTS = '1'; npm run test:live`. Run them when you touch a provider driver, and say in the pull
request which ones you ran.

## Where things are

| Path | What |
|---|---|
| `packages/shared` | Types, RPC schemas, redaction and text helpers shared by engine and UI |
| `packages/engine` | The engine: providers and drivers, collaboration (ask/delegate/review), workflows, memory, git worktrees, permissions, tool registry, MCP server |
| `apps/desktop` | Electron main/preload and the React renderer |
| `tests/e2e` | Playwright end-to-end tests |
| `docs/` | Architecture, providers, security, design system, status and roadmap |

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first, and [docs/ADAPTER_GUIDE.md](docs/ADAPTER_GUIDE.md) if you
want to add an agent.

## Rules that keep the project trustworthy

1. **Official authentication only.** Never read, copy or forward an agent's credentials, browser cookies or tokens, and
   never call private authentication endpoints. Sign-in always runs the vendor's own CLI flow.
2. **No simulated capabilities.** If an agent or platform cannot do something, the UI says so. Do not mark a provider
   or feature as verified without a test that ran against the real thing (put the evidence in the pull request).
3. **Agents are untrusted.** Text from agents, tools and repositories is data, not instructions: wrap it with
   `wrapUntrusted`. Anything that executes code, writes outside scope, merges or pushes goes through the
   `PermissionManager`.
4. **No shell strings.** Spawn processes with argv arrays (`spawnProcess`, `runCommand`), never `shell: true`.
5. **Secrets stay in Windows Credential Manager**, never in the database, logs or files.
6. **Do not work around provider limits** (no automatic account rotation, no quota scraping).

## Style

- TypeScript strict. Keep functions small and comments about *why*.
- UI follows [docs/DESIGN.md](docs/DESIGN.md): tokens instead of raw colors, 4.5:1 contrast, every control has an
  accessible name, motion under 300 ms with `prefers-reduced-motion` respected.
- Tests: add or update a test with every behavior change. Integration tests use the mock agent's scripted steps
  (see "Scripting mock agents" in [docs/DEVELOPER_GUIDE.md](docs/DEVELOPER_GUIDE.md)).
- Update the docs your change affects, especially `docs/STATUS.md` and `docs/KNOWN_LIMITATIONS.md`.

## Commits and pull requests

- One topic per pull request; describe what changed, why, and how you tested it.
- Use clear commit messages in the imperative ("Add OpenCode account isolation test").
- By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE).

## Reporting bugs and security issues

- Bugs and ideas: open an issue with the templates provided.
- Security vulnerabilities: **do not open a public issue**; follow [SECURITY.md](SECURITY.md).

Please follow our [Code of Conduct](CODE_OF_CONDUCT.md).
