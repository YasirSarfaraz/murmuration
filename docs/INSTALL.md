# Installing Murmuration

## Requirements

| Requirement | Notes |
|---|---|
| Windows 11 (x64) | Windows 10 21H2+ x64 should work; it is not tested. ARM64 builds are not produced yet. |
| Git for Windows | Needed for worktrees, diffs, Code review and checkpoints. Without git, projects still work, but isolated parallel work is unavailable. |
| At least one agent CLI, signed in | Claude Code, Codex, Antigravity CLI, Gemini CLI or OpenCode. See [PROVIDERS.md](PROVIDERS.md). |
| `uv` (optional) | Only for installing curated / CLI-Anything tools from the Tools page (<https://docs.astral.sh/uv/>). |

Murmuration does not need administrator rights.

## Installer or portable

Builds exist for Windows x64 (`*-x64.exe`) and Windows on ARM (`*-arm64.exe`, built but not yet tested on ARM
hardware).

The packaging step produces two files in `release/<version>/`:

| File | Use |
|---|---|
| `Murmuration-Setup-<version>-x64.exe` | NSIS installer, per-user (no admin). You can choose the folder. Creates Start-menu and desktop shortcuts and an uninstaller. |
| `Murmuration-<version>-portable-x64.exe` | A single executable to run without installing. It unpacks to a temporary folder on each start, so it starts more slowly. |

`release/<version>/win-unpacked/Murmuration.exe` is the unpacked app, used by the packaged end-to-end tests.

### SmartScreen

The builds are **not code-signed**: no signing certificate was available. On first start, Windows SmartScreen may show
*"Windows protected your PC"*. Choose **More info → Run anyway** only if you built the file yourself or obtained it
from a source you trust. To verify a file, compare its SHA-256, which `npm run package:win` prints, with
`Get-FileHash .\Murmuration-Setup-0.1.0-x64.exe -Algorithm SHA256`.

## Where data is stored

| What | Location |
|---|---|
| Database (sessions, timeline, tasks, memory, approvals, audit log) | `%APPDATA%\Murmuration\alien.db` (SQLite, WAL) |
| Logs (JSON lines, secrets redacted) | `%APPDATA%\Murmuration\logs\` |
| Agent transcripts and per-run scratch files | `%APPDATA%\Murmuration\transcripts\`, `%APPDATA%\Murmuration\run\` |
| Tools installed from the Tools page (isolated uv environments) | `%APPDATA%\Murmuration\tools\` |
| Git worktrees for isolated agent tasks | `%LOCALAPPDATA%\Murmuration\wt\` (configurable in Settings) |
| Extra agent accounts (each CLI's own sign-in for that account) | `%APPDATA%\Murmuration\accounts\<id>\` |
| Images attached to messages | `%APPDATA%\Murmuration\attachments\<session>\` |
| Skill pack files (written at startup, attached only where you turn it on) | `%APPDATA%\Murmuration\skills\superpowers\` |
| Optional API keys and MCP server secrets | Windows Credential Manager, service "Murmuration", scoped to this profile. Never stored in files. |

Agent CLIs keep their own sign-in state in their usual places (for example `~\.claude`, `~\.codex`, Credential Manager).
Murmuration does not read those secrets.

**Renamed from Alien AI.** If you used the app under its earlier name, it keeps using your existing folder
`%APPDATA%\Alien AI` (moving it would break the file paths stored inside), and secrets saved under the old Credential
Manager name are moved to "Murmuration" the first time they are used. Existing git worktrees stay where they are;
new ones go to `%LOCALAPPDATA%\Murmuration\wt`.

## Uninstalling

Use *Settings → Apps → Installed apps → Murmuration → Uninstall* (or the uninstaller in the install folder). Your data
under `%APPDATA%\Murmuration` is **kept** so that a reinstall finds your sessions. Delete that folder, and
`%LOCALAPPDATA%\Murmuration\wt` for worktrees, to remove everything; this also removes the sign-ins of any extra
accounts you added. Optional API keys and MCP server secrets are removed when you delete the key or the server in the
app; before uninstalling, do that, or remove the entries named "Murmuration" under *Credential Manager → Windows
Credentials*.

## Building the installer yourself

```powershell
npm install
npm run package:win
```

This runs `electron-vite build` and then electron-builder (`apps/desktop/electron-builder.yml`). The first run
downloads the Electron runtime and NSIS from their official GitHub releases. node-pty and the keyring binding ship
prebuilt N-API binaries, so no C++ toolchain is needed. To check a packaged build end to end:

```powershell
$env:ALIEN_E2E_EXE = "$PWD\release\0.1.0\win-unpacked\Murmuration.exe"; npm run test:e2e
```
