import type { AppSettings, ParticipantRole, PermissionProfile, SessionSettings } from './model.js';

/** Commands safe enough to allow without asking when a profile uses the allowlist policy. */
export const SAFE_SHELL_PREFIXES: readonly string[] = [
  'git status',
  'git diff',
  'git log',
  'git show',
  'git branch',
  'npm test',
  'npm run test',
  'npm run lint',
  'npm run typecheck',
  'npx vitest',
  'npx tsc',
  'pnpm test',
  'yarn test',
  'pytest',
  'python -m pytest',
  'go test',
  'cargo test',
  'dotnet test',
  'dir',
  'ls',
  'type ',
  'cat ',
  'Get-ChildItem',
  'Get-Content',
  'Select-String',
  'rg ',
  'findstr',
];

export const DEFAULT_PERMISSIONS: Record<ParticipantRole, PermissionProfile> = {
  lead: {
    fileWrite: 'project',
    shell: 'allowlist',
    shellAllowlist: [...SAFE_SHELL_PREFIXES],
    network: 'ask',
    canDelegate: true,
    // Registry tools that execute code ask the user unless allow-listed here or allowed for the session.
    toolAllowlist: [],
    autoApproveReads: true,
    additionalDirectories: [],
  },
  worker: {
    fileWrite: 'worktree',
    shell: 'allowlist',
    shellAllowlist: [...SAFE_SHELL_PREFIXES],
    network: 'ask',
    canDelegate: false,
    // Registry tools that execute code ask the user unless allow-listed here or allowed for the session.
    toolAllowlist: [],
    autoApproveReads: true,
    additionalDirectories: [],
  },
  consultant: {
    fileWrite: 'none',
    shell: 'allowlist',
    shellAllowlist: [...SAFE_SHELL_PREFIXES],
    network: 'ask',
    canDelegate: false,
    toolAllowlist: [],
    autoApproveReads: true,
    additionalDirectories: [],
  },
  reviewer: {
    fileWrite: 'none',
    shell: 'allowlist',
    shellAllowlist: [...SAFE_SHELL_PREFIXES],
    network: 'deny',
    canDelegate: false,
    toolAllowlist: [],
    autoApproveReads: true,
    additionalDirectories: [],
  },
  judge: {
    fileWrite: 'none',
    shell: 'allowlist',
    shellAllowlist: [...SAFE_SHELL_PREFIXES],
    network: 'deny',
    canDelegate: false,
    toolAllowlist: [],
    autoApproveReads: true,
    additionalDirectories: [],
  },
};

export const DEFAULT_SESSION_SETTINGS: SessionSettings = {
  maxDelegationDepth: 3,
  maxConcurrentRuns: 4,
  maxTasks: 40,
  maxTurnsPerTask: 12,
  taskTimeoutSec: 30 * 60,
  syncWaitSec: 15 * 60,
  sessionBudgetMinutes: 240,
  autoDeliverInbox: true,
  debateRounds: 2,
  reviewRounds: 2,
  useWorktrees: true,
};

export const DEFAULT_APP_SETTINGS: AppSettings = {
  theme: 'dark',
  defaultMode: 'lead_workers',
  maxConcurrentRuns: 6,
  maxConcurrentRunsPerProvider: 3,
  defaultSessionSettings: DEFAULT_SESSION_SETTINGS,
  defaultPermissions: {
    lead: DEFAULT_PERMISSIONS.lead,
    worker: DEFAULT_PERMISSIONS.worker,
    consultant: DEFAULT_PERMISSIONS.consultant,
    reviewer: DEFAULT_PERMISSIONS.reviewer,
  },
  terminalProfiles: [
    { id: 'powershell', name: 'Windows PowerShell', command: 'powershell.exe', args: ['-NoLogo'] },
    { id: 'pwsh', name: 'PowerShell 7', command: 'pwsh.exe', args: ['-NoLogo'] },
    { id: 'cmd', name: 'Command Prompt', command: 'cmd.exe', args: [] },
    { id: 'gitbash', name: 'Git Bash', command: 'C:\\Program Files\\Git\\bin\\bash.exe', args: ['--login', '-i'] },
    { id: 'wsl', name: 'WSL', command: 'wsl.exe', args: [] },
  ],
  defaultTerminalProfile: 'powershell',
  telemetry: false,
  logLevel: 'info',
};

/** Agent identity colors (UI + timeline labels). */
export const PROVIDER_COLORS: Record<string, string> = {
  claude: '#E8915B',
  codex: '#4F9DFF',
  gemini: '#A78BFA',
  antigravity: '#C084FC',
  opencode: '#94A3B8',
  mock: '#F472B6',
  user: '#3DDC97',
  system: '#64748B',
};
