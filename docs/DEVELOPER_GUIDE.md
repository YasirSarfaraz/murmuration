# Developer guide

## Repository layout

```
apps/desktop/                 Electron app (electron-vite)
  src/main/                   main process: window, IPC, EngineHost (forks the engine as a utility process)
  src/preload/                contextBridge API (window.alien)
  src/renderer/src/           React 19 UI
    components/               ui.tsx (primitives), bento.tsx (trays, Roll, Sparkline…), identity.tsx, Markdown.tsx
    features/                 session (timeline, composer, sidebar), dialogs, terminal
    pages/                    Dashboard, Agents, Review, Workflows (builder), Tools, Terminals, Settings, Diagnostics
    lib/                      rpc.ts (WebSocket JSON-RPC client), motion.ts (timing functions), format.ts
    store/app.ts              zustand store + engine event reducer
  electron-builder.yml        Windows packaging (NSIS + portable)
  test/                       renderer library unit tests
packages/shared/              types (model.ts), RPC schemas (rpc.ts, zod), events, defaults, redaction, text utils
packages/engine/              the engine (Node, runs inside the Electron utility process or standalone)
  src/providers/              manifests, registry, drivers: claude.ts, codex.ts, acp.ts, mock.ts
  src/sessions/               runtime (agent processes/turns), service (sessions), scheduler, workspaces
  src/comms/collaboration.ts  communication engine: tasks, delegation, consultation, inbox, budgets, cancellation
  src/workflows/              runner (modes + custom DAGs), builtin templates, chooseMode, parseVerdict
  src/mcp/                    MCP server (agent tools), tokens, stdio bridge
  src/permissions/            policy + PermissionManager (approvals)
  src/tools/registry.ts       tool registry (list_tools / run_tool)
  src/git/                    git wrapper, worktrees, checkpoints
  src/persistence/            SQLite (node:sqlite) schema + repositories
  src/server/http.ts          127.0.0.1 HTTP: /ui (WebSocket JSON-RPC), /mcp, /healthz
  src/engine.ts               composition root + RPC handlers
  resources/                  bundled data (CLI-Anything registry snapshot)
  test/                       unit + integration tests, fixtures (fake CLIs, mock ACP agent), live tests
tests/e2e/                    Playwright tests driving the real Electron app
scripts/                      package-win.mjs, make-icon.cjs
docs/                         documentation
```

## Prerequisites

Node ≥ 22.12 (developed on Node 24), npm, Git for Windows. Run `npm install` at the root; it uses npm workspaces.
If Electron's binary is missing after install, run `node node_modules/electron/install.js`.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Electron app with hot reload (renderer) and rebuilds (main/engine) |
| `npm run build` | Production build into `apps/desktop/out` |
| `npm run typecheck` | `tsc` for shared, engine (including tests) and desktop |
| `npm test` | Vitest: unit and integration tests (mock agents and fake CLIs; no AI usage) |
| `npm run test:e2e` | Builds, then runs Playwright against the Electron app (isolated profile in a temp dir) |
| `npm run test:live` | Opt-in live acceptance tests against your real, signed-in CLIs (uses a little quota) |
| `npm run package:win` | Installer and portable exe into `release/<version>/` |
| `npm run package:win:arm64` | The same for Windows on ARM (fetches the ARM64 Credential Manager binding without changing the lockfile; cannot be run on an x64 machine) |
| `node scripts/vendor-superpowers.mjs [path]` | Regenerates the skill pack module (`packages/engine/src/resources/superpowers.generated.ts`) from a superpowers clone (default `.research/superpowers`); Markdown only |

Running the engine standalone (useful for debugging the protocol):
`npx tsx packages/engine/src/main.ts --data-dir <dir>`. It prints the port and UI token.

## Testing strategy

| Layer | Where | Notes |
|---|---|---|
| Unit | `packages/*/test`, `apps/desktop/test` | Redaction, text, policy, process (`.cmd` shims, paths with spaces, injection resistance, tree kill), drivers against **fake CLIs** that replay the real protocols (`fixtures/fake-claude.mjs`, `fake-codex.mjs`, `mock-acp-agent.mjs`), motion curves, formatters |
| Integration | `engine.integration.test.ts`, `workflows.integration.test.ts` (including restart/resume and stop at step boundaries), `tools.integration.test.ts` (including external MCP servers, with `fixtures/echo-mcp-server.mjs`), `accounts.integration.test.ts`, `memory.integration.test.ts`, `stdio-bridge.test.ts` | A real engine (SQLite, MCP over HTTP, git worktrees) with **mock agents** whose behavior is scripted per participant |
| End-to-end | `tests/e2e/app.e2e.ts` | Real Electron app: dashboard, agents, a mock multi-agent session through the composer, approvals, persistence across restart, workflow builder, review mode, tool registry, a ConPTY terminal, secret storage, a second account of a provider, the signal map, memory panel, Usage page, an MCP server added through the UI, an image message, Markdown export (the save dialog is answered in the main process), a review run resumed after the app closed mid-run, and an **axe-core accessibility scan** (WCAG 2 A/AA; serious or critical violations fail the test). Set `ALIEN_E2E_EXE` to run it against a packaged build. Screenshots go to `tests/e2e/.artifacts/screenshots`. |
| Live | `packages/engine/test/live/acceptance.live.test.ts` | Real Claude Code, Codex and Antigravity: consultation in both directions, Antigravity as primary, an independent review, tests passing in a scratch repository, account isolation and the skill pack (these two send no prompt), and an attached image (one short prompt per CLI). Approvals are auto-granted inside the scratch repo only; pushes are denied. `ALIEN_LIVE_OUT=<dir>` saves the timelines. Filter with `-t "Antigravity"`. |

### Scripting mock agents

The mock agent runs the first `mock` fenced block it finds in its prompt:

````
```mock
{"steps": [{"say": "Working…"}, {"tool": "ask_agent", "args": {"agent": "helper", "question": "…"}}, {"say": "Done: {{last}}"}]}
```
````

Steps: `say`, `think`, `tool` (a real MCP call; the result goes into `{{last}}`), `permission` (asks through the real
permission system), `write` (a file in its workspace), `sleep`, `plan`, `fail`. A block tagged with a participant
handle (` ```mock:reviewer `) applies only to that participant and takes precedence, so one message can script every role
of a workflow. Set `ALIEN_MOCK_FAST=1` in the provider's environment to stream without delays.

## Conventions

- TypeScript strict; shared types live in `packages/shared`; RPC parameters are validated with zod in `rpc.ts`.
- Never use `shell: true`. Use `spawnProcess` and `runCommand` from `platform/process.ts`; they handle `.cmd` shims with
  argument escaping and kill process trees with `taskkill /T /F`.
- Anything an agent can trigger that executes code or changes state outside its scope goes through `PermissionManager`.
- Agent-visible text that comes from other agents or tools is wrapped in `<untrusted-content>`.
- UI motion follows [DESIGN.md](DESIGN.md): `--ease-out` for entrances and presses (160 ms `scale(0.97)`), UI motion
  under 300 ms, and under `prefers-reduced-motion` movement is removed while short fades remain.
- Every interactive control needs an accessible name (a visible label, `aria-label`, or `Switch`'s `ariaLabel`); the
  E2E accessibility scan enforces this.
- Do not claim a provider feature works without a test. Update `verification` and `verificationNote` in
  `providers/manifests.ts` only with evidence.

## Code signing

Builds are unsigned by default. electron-builder signs the installer, the portable exe and the app executable
automatically when a certificate is available in the environment:

```powershell
$env:WIN_CSC_LINK = 'C:\path\to\certificate.pfx'   # or an https:// URL, or the base64-encoded file
$env:WIN_CSC_KEY_PASSWORD = '…'                     # falls back to CSC_KEY_PASSWORD
npm run package:win
```

`WIN_CSC_LINK` falls back to `CSC_LINK`. Keep both out of the repository and out of shell history (use your CI's secret
store). Cloud signing (Azure Trusted Signing) and hardware tokens are configured through `win.sign` in
`apps/desktop/electron-builder.yml`; see electron-builder's Windows code-signing guide. Auto-update is not implemented and
should only be added on top of signed releases.
