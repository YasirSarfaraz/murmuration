# Third-party notices

Murmuration is licensed under Apache-2.0. It bundles or depends on the open-source software and data listed below, under
their respective licenses. Full license texts ship inside each package in `node_modules/<package>/LICENSE*`, and in the
packaged app under `resources/app.asar` (renderer and engine bundles) or `resources/app.asar.unpacked/node_modules`.
The Electron runtime's own notices are in `LICENSES.chromium.html` and `LICENSE.electron.txt` next to `Murmuration.exe`.

## Runtime dependencies (bundled into the app)

| Package | Version | License | Used for |
|---|---|---|---|
| electron | 45.6.1 | MIT | Application runtime (includes Chromium and Node.js; see their notices) |
| node-pty | 1.1.0 | MIT | ConPTY terminals (ships Microsoft's conpty.dll/OpenConsole.exe, MIT) |
| @napi-rs/keyring | 2.1.2 | MIT | Windows Credential Manager access |
| @agentclientprotocol/sdk | 2.13.0 | Apache-2.0 | ACP client (Antigravity, Gemini CLI, OpenCode, custom agents) |
| @modelcontextprotocol/server, /client, /node | 2.4.0 / 2.4.0 / 2.1.2 | Apache-2.0 | MCP server for agent tools |
| ws | 8.23.1 | MIT | WebSocket server (engine ⇄ UI) |
| zod | 4.6.7 | MIT | Schema validation |
| cross-spawn | 7.1.2 | MIT | Safe spawning of `.cmd` shims on Windows |
| react, react-dom | 19.3.1 | MIT | UI |
| radix-ui | 1.8.4 | MIT | Accessible UI primitives |
| @xyflow/react | 13.0.3 | MIT | Workflow builder canvas |
| @xterm/xterm, @xterm/addon-fit | 6.0.0 / 0.11.0 | MIT | Terminal rendering |
| @tanstack/react-virtual | 3.14.32 | MIT | Virtualized timeline |
| react-markdown, remark-gfm, rehype-highlight | 10.1.0 / 4.0.1 / 7.0.2 | MIT | Markdown rendering |
| highlight.js | 11.12.0 | BSD-3-Clause | Code highlighting |
| lucide-react | 1.89.0 | ISC | Icons |
| zustand | 5.1.0 | MIT | UI state |
| clsx | 2.1.1 | MIT | Class names |
| react-resizable-panels | 4.27.2 | MIT | Resizable layout |
| tailwindcss | 4.3.5 | MIT | Styling (compiled CSS) |
| @fontsource-variable/inter | 5.3.1 | OFL-1.1 | Inter typeface (© The Inter Project Authors) |
| @fontsource-variable/jetbrains-mono | 5.3.1 | OFL-1.1 | JetBrains Mono typeface (© JetBrains) |

Transitive dependencies of these packages carry their own licenses (MIT, ISC, Apache-2.0, BSD).

## Build and test tools (not shipped)

TypeScript 7.0.2 (Apache-2.0), Vite 8.4.2 (MIT), electron-vite 6.0.0 (MIT), electron-builder 26.18.0 (MIT),
@vitejs/plugin-react 6.3.1 (MIT), @tailwindcss/vite 4.3.5 (MIT), Vitest 5.1.2 (MIT), Playwright 1.65.2 (Apache-2.0),
@axe-core/playwright and axe-core 4.14.1 (MPL-2.0; accessibility scan in the E2E tests), cross-env 10.1.0 (MIT). The
installer is built with NSIS (zlib/libpng license).

## Bundled data

| Data | Source | License |
|---|---|---|
| CLI-Anything harness registry snapshot (`packages/engine/resources/cli-anything-registry.json`) | HKUDS/CLI-Anything `registry.json` at revision `34f519533bc175d2fe287ab8316b0dd99bb9cc43` | Apache-2.0 |
| Superpowers skill pack subset (`packages/engine/src/resources/superpowers.generated.ts`; written to `<data folder>/skills/superpowers` and attached only to sessions where you turn it on) | obra/superpowers v7.0.2 at revision `22f0b463e7a5e579904dd6211a520321035526f7`: six skills (test-driven-development, systematic-debugging, verification-before-completion, requesting-code-review, receiving-code-review, writing-plans), Markdown only, with the original LICENSE and a NOTICE | MIT (© 2025 Jesse Vincent) |

The individual CLI-Anything harnesses are **not** bundled. Each one is downloaded from its source only when you install
it, under its own license as listed in the catalog.

## Optional tools installed on request (not bundled)

| Tool | License |
|---|---|
| graphify (`graphifyy` 0.9.128, Graphify-Labs) | Apache-2.0 / MIT |
| CLI-Anything harnesses (HKUDS and contributors) | Apache-2.0 unless the harness states otherwise |

## Projects that informed the design (no code copied unless noted)

| Project | License | Use |
|---|---|---|
| OrchestratorInc/agent-orchestrator | Apache-2.0 | Architecture reference (session/agent lifecycle, worktrees) |
| BeehiveInnovations/pal-mcp-server | Apache-2.0 | Reference for cross-model consultation patterns over MCP |
| HKUDS/CLI-Anything | Apache-2.0 | Registry data (above) |
| obra/superpowers | MIT (© 2025 Jesse Vincent) | Its verification-before-completion and code-review discipline shaped the review and consensus prompts; a subset is bundled as the optional skill pack (above) |
| thedotmack/claude-mem | Apache-2.0 | The progressive-disclosure memory pattern (compact index first, full entries on request) behind `memory_search` / `memory_get` / `session_digest`; no code copied |
| affaan-m/ecc, morluto/rea, paperclipai/paperclip | MIT | Evaluated; see the research report |
| Graphify-Labs/graphify | Apache-2.0 / MIT | Curated optional tool |
| bento-ui-motion-grid skill (bento-ui-motion-skill.vercel.app) | as published by its author | Design and motion language; its timing functions (spring, soft, expo, io) were re-implemented in `lib/motion.ts` |
| emilkowalski/skills | MIT (© 2026 Emil Kowalski) | Motion and interaction rules (ease-out curves, press feedback, durations, reduced motion); no code copied |
| pbakaus/impeccable | Apache-2.0 | Product-UI critique rules (no decorative load choreography, skeletons, no one-sided accent bars, no emoji icons); no code copied |
| Leonxlnx/taste-skill | MIT (© 2026 Leonxlnx) | Anti-template design guidance; no code copied |
| VoltAgent/awesome-design-md | MIT (© 2026 VoltAgent) | DESIGN.md structure for `docs/DESIGN.md`; no brand system copied |
| enesozturk/dimensional-drawing | MIT (© 2026 Enes Ozturk) | Spatial-diagram guidance for the signal map; no code copied |
| oil-oil/oil-ui | MIT (© 2026 oil-oil) | Component and density reference; no code copied |
| addyosmani/web-quality-skills, ibelick/ui-skills | MIT | Accessibility and interface-quality checklists used in the audit; no code copied |
| benjitaylor/skills | no license file | Read as reference only; nothing copied |
| vercel-labs/skills | MIT (© 2026 Vercel, Inc.) | Used to discover the skills above; not bundled |

The agent CLIs themselves (Claude Code, Codex, Antigravity CLI, Gemini CLI, OpenCode) are **not** bundled. They are
installed and licensed separately by their vendors, under their own terms.
