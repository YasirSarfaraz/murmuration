# Adding an agent provider

There are three ways to add an agent, from least to most work.

## 1. No code: a custom ACP agent

If the agent speaks the **Agent Client Protocol** (ACP: JSON-RPC over stdio, `initialize` → `session/new` →
`session/prompt`, streaming `session/update`, `session/request_permission`), add it in the app:
*Agents → Add custom agent* with its command, arguments (for example `acp` or `--acp`) and an optional login command.
The generic `acp` driver handles streaming, tool calls, plans, permissions, cancellation (`session/cancel`), resume
(`session/load` when advertised), models (from session config options), and MCP (HTTP when the agent advertises
`mcpCapabilities.http`, otherwise the stdio bridge). Custom agents are marked **unverified**.

## 2. A built-in ACP manifest

For a well-known ACP agent, add a manifest to `packages/engine/src/providers/manifests.ts` with `driver: 'acp'`:

```ts
{
  id: 'myagent',
  displayName: 'My Agent',
  vendor: 'Example',
  color: PROVIDER_COLORS.custom!,
  description: 'What it is and how it is driven.',
  driver: 'acp',
  verification: 'unverified',               // only 'verified'/'partial' with live evidence (+ verificationNote)
  binaries: { names: ['myagent'], extraPaths: ['%LOCALAPPDATA%\\MyAgent\\myagent.exe'] },
  versionArgs: ['--version'],
  launchArgs: ['acp'],
  login: { args: ['login'], notes: 'Runs the vendor sign-in in a terminal.' },
  logout: { args: ['logout'] },
  authProbe: 'acp',                         // or 'credential-manager' + credentialTarget, or 'none'
  cliModels: { args: ['models'] },          // optional: a CLI that prints model ids (TSV/lines)
  cliUsage: { args: ['usage'], percentMeans: 'remaining' }, // optional, only if the vendor exposes it
  install: { command: ['npm', 'install', '-g', 'myagent'], url: 'https://example.com/docs' },
  capabilities: { ...ACP_CAPABILITIES },     // includes images: set it to false if the agent cannot take images
  // Optional: the CLI's documented variable(s) for a separate home folder, so users can add more accounts.
  // Each variable maps to a sub-folder of the account's home ('' = the home itself), e.g. { XDG_DATA_HOME: 'data' }.
  accountHome: { vars: { MYAGENT_HOME: '' }, verified: false, note: 'From the vendor docs; isolation not yet tested.' },
  // …or, when the CLI keeps one global sign-in (no profile option):
  // accountsUnsupported: 'One fixed Credential Manager entry and no profile option.',
  limitations: ['State honestly what does not work.'],
}
```

Accounts: with `accountHome`, *Add account* creates an instance `<id>-<slug>` that runs the same CLI with those
variables pointing at `<data folder>/accounts/<instance>`. Set `verified: true` only after a live test shows a new home
starts signed out while the default sign-in is untouched (see the account isolation test in
`test/live/acceptance.live.test.ts`).

Rules: use only the vendor's supported sign-in. Never read credential files or browser cookies. Only show usage the
vendor reports. List every limitation.

## 3. A new driver

For a CLI with its own protocol (as with Claude Code's stream-json and Codex's app-server), implement `ProviderDriver`
and `AgentSession` from `providers/types.ts`:

```ts
interface ProviderDriver {
  kind: DriverKind;
  detect(manifest, config): Promise<DetectResult>;            // binary + version (resolveExecutable, runCommand)
  authStatus(manifest, binary, config): Promise<AuthResult>;   // documented status command only
  listModels(manifest, binary, config): Promise<ModelInfo[]>;
  usage?(manifest, binary, config): Promise<UsageSnapshot | undefined>;
  createSession(manifest, options: CreateSessionOptions): Promise<AgentSession>;
  test?(manifest, binary, config, logger): Promise<{ ok: boolean; message: string }>; // handshake, no prompt if possible
}

interface AgentSession {
  nativeSessionId; busy; alive;
  onEvent(listener): () => void;   // emit AgentEvent: session, turn_started, text_delta/completed, reasoning_*,
                                   // tool_started/completed, plan, usage, notice …
  send({ text }): Promise<TurnResult>;
  steer(text): Promise<boolean>;   // false when unsupported — never fake it
  interrupt(): Promise<void>;      // protocol-level first, then kill the process tree
  dispose(): Promise<void>;
}
```

`CreateSessionOptions` gives you `cwd`, `model`, `resumeId`, `instructions` (identity and collaboration protocol, to
append to the agent's system prompt), `mcp` (`{ name, url, token, toolTimeoutSec }` for the engine's MCP server),
`permissions` (the participant's profile), `permissionHandler` (await it for every native permission request and map
its decision onto the provider's protocol), `additionalDirectories`, `runDir`, `transcript`, and `apiKey` (only in
API-key mode).

Implementation checklist:

- Spawn with `spawnProcess` (no shell; `.cmd` shims handled), with an environment from `buildChildEnv`. Pass the MCP
  token through a file, environment variable or header, never on the command line.
- Map every permission request through `permissionHandler`. Do not auto-approve inside the driver.
- Emit `turn_started` as soon as the agent starts a turn. The runtime uses it to apply a stop that raced the start.
- Report `nativeSessionId` so sessions resume after a restart, and fall back to a new session if the stored one is gone.
- Register the driver: add its `DriverKind` in `packages/shared/src/model.ts` and its instance in
  `ProviderRegistry`'s constructor (tests can inject drivers with `Engine.start({ extraDrivers })`).

## Testing a provider

1. **Fake CLI fixture** (`packages/engine/test/fixtures/fake-<name>.mjs`): a small script that speaks the protocol
   deterministically, including interrupts, approvals and edge cases you observed. Driver tests run against it. See
   `fake-claude.mjs` and `fake-codex.mjs`.
2. **Driver tests** in `drivers.test.ts`: detection, auth parsing, a streamed turn, an approval round-trip, interrupt,
   resume.
3. **Live test** (opt-in) in `test/live/acceptance.live.test.ts`: the real CLI in a scratch repository, both as primary
   and as helper. Only then set `verification: 'verified'` (or `'partial'`) with a `verificationNote` that says what
   was verified and when.
