import { PROVIDER_COLORS } from '@alien/shared';
import { EMPTY_CAPABILITIES, type ProviderManifest } from './types.js';

const ACP_CAPABILITIES = {
  ...EMPTY_CAPABILITIES,
  /** Images are sent only when the agent advertises promptCapabilities.image; otherwise the user is told. */
  images: true,
  streaming: true,
  multiTurnProcess: true,
  cancel: true,
  permissionRequests: true,
  mcp: true,
  toolEvents: true,
  loginFlow: true,
  reasoning: true,
  contextWindow: true,
};

/**
 * Built-in providers. Claude Code and Codex were verified live on the development machine (see
 * docs/research/01-research-report.md); the Google and OpenCode agents are integrated through ACP and stay marked
 * "unverified" until exercised with a real signed-in installation.
 */
export const BUILTIN_MANIFESTS: ProviderManifest[] = [
  {
    id: 'claude',
    displayName: 'Claude Code',
    vendor: 'Anthropic',
    color: PROVIDER_COLORS.claude!,
    description:
      'Anthropic Claude Code CLI, driven in headless stream-json mode. Uses your own Claude Code sign-in (subscription or API key) through the unmodified binary.',
    driver: 'claude-stream',
    verification: 'verified',
    verificationNote:
      'Verified live on 2026-12-08 with the user’s subscription: as primary and as consultant (Claude ↔ Codex both directions, Claude ↔ Antigravity), streaming, approvals, MCP collaboration tools, test runs, extra accounts (CLAUDE_CONFIG_DIR), the skill pack, and image inputs (it named the color of an attached test image).',
    binaries: {
      names: ['claude'],
      extraPaths: ['%USERPROFILE%\\.local\\bin\\claude.exe', '%APPDATA%\\npm\\claude.cmd'],
    },
    versionArgs: ['--version'],
    launchArgs: [],
    login: { args: ['auth', 'login'], notes: 'Runs Anthropic’s own sign-in flow in a terminal. The app never sees your credentials.' },
    logout: { args: ['auth', 'logout'] },
    authProbe: 'claude-auth-status',
    install: {
      command: ['powershell.exe', '-NoProfile', '-Command', 'irm https://claude.ai/install.ps1 | iex'],
      url: 'https://code.claude.com/docs/en/setup',
      notes: 'Official native installer. Alternatively: npm install -g @anthropic-ai/claude-code',
    },
    capabilities: {
      ...EMPTY_CAPABILITIES,
      images: true,
      streaming: true,
      multiTurnProcess: true,
      resume: true,
      cancel: true,
      steer: false,
      permissionRequests: true,
      modelDiscovery: true,
      usage: true,
      contextWindow: true,
      mcp: true,
      toolEvents: true,
      loginFlow: true,
      logoutFlow: true,
      reasoning: true,
    },
    limitations: [
      'Quota figures arrive with each run (rate_limit_event); there is no standalone quota query.',
      'Mid-turn steering is not supported; new messages are queued until the current turn ends.',
      'Anthropic’s terms describe subscription use as “ordinary, individual usage”; heavy automation may require an API key.',
    ],
    accountHome: {
      vars: { CLAUDE_CONFIG_DIR: '' },
      verified: true,
      note: 'Each account uses its own CLAUDE_CONFIG_DIR folder with its own sign-in (verified: an empty folder reports “not logged in”).',
    },
  },
  {
    id: 'codex',
    displayName: 'Codex',
    vendor: 'OpenAI',
    color: PROVIDER_COLORS.codex!,
    description: 'OpenAI Codex CLI, driven through its official app-server protocol. Uses your own ChatGPT sign-in or API key.',
    driver: 'codex-appserver',
    verification: 'verified',
    verificationNote:
      'Verified live on 2026-12-08 with the user’s ChatGPT sign-in: as primary and as consultant (Codex ↔ Claude), streaming, approvals (including MCP tool elicitation), quota windows, test runs, extra accounts (CODEX_HOME), the skill pack, and image inputs (it named the color of an attached test image).',
    binaries: {
      names: ['codex'],
      extraPaths: ['%LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin\\codex.exe', '%APPDATA%\\npm\\codex.cmd'],
    },
    versionArgs: ['--version'],
    launchArgs: ['app-server'],
    login: { args: ['login'], notes: 'Opens the official ChatGPT sign-in in your browser.' },
    logout: { args: ['logout'] },
    authProbe: 'codex-app-server',
    install: {
      command: ['npm', 'install', '-g', '@openai/codex'],
      url: 'https://developers.openai.com/codex/cli',
    },
    capabilities: {
      ...EMPTY_CAPABILITIES,
      images: true,
      streaming: true,
      multiTurnProcess: true,
      resume: true,
      cancel: true,
      steer: true,
      permissionRequests: true,
      modelDiscovery: true,
      usage: true,
      contextWindow: true,
      mcp: true,
      toolEvents: true,
      sandbox: true,
      loginFlow: true,
      logoutFlow: true,
      reasoning: true,
    },
    limitations: ['Images are passed as local image files (localImage input items).'],
    accountHome: {
      vars: { CODEX_HOME: '' },
      verified: true,
      note: 'Each account uses its own CODEX_HOME folder with its own auth.json (verified: an empty folder reports “Not logged in”).',
    },
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity CLI',
    vendor: 'Google',
    color: PROVIDER_COLORS.antigravity!,
    description:
      'Google Antigravity CLI (agy), Google’s current coding agent CLI, driven through the Agent Client Protocol (agy acp).',
    driver: 'acp',
    verification: 'verified',
    verificationNote:
      'Verified live on 2026-12-08/09: detection, sign-in probe, models, weekly usage, the ACP handshake, answering another agent’s review (reading files, running tests with approvals), as the primary agent calling ask_agent through the murmur MCP tools, resuming its own session after a restart (session/load), and image inputs (it named the color of an attached test image).',
    binaries: { names: ['agy'], extraPaths: ['%LOCALAPPDATA%\\agy\\bin\\agy.exe'] },
    versionArgs: ['--version'],
    launchArgs: ['acp'],
    login: { args: ['acp', '--login'], notes: 'Runs Antigravity’s own Google sign-in (agy acp --login) in a terminal.' },
    authProbe: 'credential-manager',
    credentialTarget: { service: 'gemini', account: 'antigravity' },
    cliModels: { args: ['models'] },
    cliUsage: { args: ['usage'], percentMeans: 'remaining' },
    install: {
      command: ['winget', 'install', '-e', '--id', 'Google.AntigravityCLI'],
      url: 'https://antigravity.google/docs/cli',
      notes: 'See Google’s documentation for the current installer.',
    },
    capabilities: { ...ACP_CAPABILITIES, modelDiscovery: true, usage: true },
    limitations: [
      'Agy has no non-interactive auth-status command; status is inferred from its Credential Manager entry and a successful `agy usage` call.',
      'Quota is the weekly figure reported by `agy usage`.',
    ],
    accountsUnsupported:
      'Antigravity CLI keeps its sign-in in one fixed Windows Credential Manager entry and has no profile or config-folder option, so only one account per Windows user is possible.',
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    vendor: 'Google',
    color: PROVIDER_COLORS.gemini!,
    description: 'Google Gemini CLI driven through the Agent Client Protocol (gemini --acp).',
    driver: 'acp',
    verification: 'unverified',
    binaries: { names: ['gemini'], extraPaths: ['%APPDATA%\\npm\\gemini.cmd'] },
    versionArgs: ['--version'],
    launchArgs: ['--acp'],
    login: { args: [], notes: 'Starts gemini interactively; choose “Sign in with Google”, then exit.' },
    authProbe: 'acp',
    install: { command: ['npm', 'install', '-g', '@google/gemini-cli'], url: 'https://geminicli.com/docs/' },
    capabilities: { ...ACP_CAPABILITIES },
    limitations: [
      'Google announced that Antigravity CLI replaces Gemini CLI for unpaid-tier and Google One users.',
      'Not verified on this machine yet: install and sign in, then use “Test connection”.',
      'Usage/quota information is not exposed through a supported interface.',
    ],
    accountHome: {
      vars: { GEMINI_CLI_HOME: '' },
      verified: false,
      note: 'Gemini CLI documents GEMINI_CLI_HOME for isolating its state. Whether its Google sign-in is isolated too (rather than kept in the OS credential store) has not been verified.',
    },
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    vendor: 'Anomaly / SST',
    color: PROVIDER_COLORS.opencode!,
    description: 'OpenCode driven through the Agent Client Protocol (opencode acp). Uses the providers configured in OpenCode.',
    driver: 'acp',
    verification: 'unverified',
    binaries: { names: ['opencode'], extraPaths: ['%APPDATA%\\npm\\opencode.cmd', '%USERPROFILE%\\.opencode\\bin\\opencode.exe'] },
    versionArgs: ['--version'],
    launchArgs: ['acp'],
    login: { args: ['auth', 'login'] },
    logout: { args: ['auth', 'logout'] },
    authProbe: 'acp',
    install: { command: ['npm', 'install', '-g', 'opencode-ai'], url: 'https://opencode.ai/docs/' },
    capabilities: { ...ACP_CAPABILITIES, logoutFlow: true },
    limitations: ['Not verified on this machine yet: install and configure a model provider, then use “Test connection”.'],
    accountHome: {
      vars: { XDG_DATA_HOME: 'data', XDG_CONFIG_HOME: 'config' },
      verified: false,
      note: 'OpenCode keeps auth.json under XDG_DATA_HOME; separate data and config folders per account are expected to isolate sign-ins (not verified).',
    },
  },
  {
    id: 'mock',
    displayName: 'Mock Agent',
    vendor: 'Murmuration (built-in)',
    color: PROVIDER_COLORS.mock!,
    description:
      'Deterministic offline agent for demos and automated tests. It follows scripted directives, calls the same collaboration tools as real agents and consumes no subscription quota.',
    driver: 'mock',
    verification: 'verified',
    binaries: { names: [] },
    launchArgs: [],
    authProbe: 'none',
    staticModels: [
      { id: 'mock-standard', label: 'Mock standard', isDefault: true, contextWindow: 200_000 },
      { id: 'mock-fast', label: 'Mock fast', contextWindow: 100_000 },
    ],
    capabilities: {
      ...EMPTY_CAPABILITIES,
      images: true,
      streaming: true,
      multiTurnProcess: true,
      resume: true,
      cancel: true,
      steer: true,
      permissionRequests: true,
      modelDiscovery: true,
      usage: true,
      contextWindow: true,
      mcp: true,
      toolEvents: true,
    },
    limitations: ['Produces scripted output only — not an AI model.'],
    accountHome: { vars: { ALIEN_MOCK_ACCOUNT_HOME: '' }, verified: true, note: 'Test agent: reports which account home it ran with.' },
  },
];

export function customAcpManifest(input: {
  id: string;
  displayName: string;
  command: string;
  args: string[];
  loginCommand?: string[];
}): ProviderManifest {
  return {
    id: input.id,
    displayName: input.displayName,
    vendor: 'Custom',
    color: '#22D3EE',
    description: `Custom ACP agent: ${input.command} ${input.args.join(' ')}`.trim(),
    driver: 'acp',
    verification: 'unverified',
    binaries: { names: [input.command] },
    versionArgs: ['--version'],
    launchArgs: input.args,
    login: input.loginCommand ? { args: input.loginCommand } : undefined,
    authProbe: 'acp',
    capabilities: { ...ACP_CAPABILITIES, loginFlow: Boolean(input.loginCommand) },
    limitations: ['Custom agents are user-supplied and unverified; review the command before enabling it.'],
    custom: true,
  };
}
