import { isAbsolute, normalize, resolve, sep } from 'node:path';
import { isSensitivePath, type PermissionProfile, type RiskLevel } from '@alien/shared';
import type { NativePermissionRequest } from '../providers/types.js';

export type PolicyVerdict = 'allow' | 'deny' | 'ask';

export interface PolicyResult {
  verdict: PolicyVerdict;
  reason: string;
  risk: RiskLevel;
}

export interface PolicyContext {
  cwd: string;
  /** Directories the agent may write to (project root or its worktree, plus additional directories). */
  writableRoots: string[];
  /** Directories the agent may read without asking. */
  readableRoots: string[];
}

const IS_WIN = process.platform === 'win32';

function canonical(p: string): string {
  const n = normalize(p).replace(/[\\/]+$/, '');
  return IS_WIN ? n.toLowerCase() : n;
}

export function isWithin(path: string, root: string): boolean {
  const p = canonical(path);
  const r = canonical(root);
  return p === r || p.startsWith(r + sep) || (IS_WIN && p.startsWith(r + '/'));
}

export function resolvePaths(paths: string[], cwd: string): string[] {
  return paths.filter(Boolean).map((p) => (isAbsolute(p) ? normalize(p) : resolve(cwd, p)));
}

// Commands that destroy data, rewrite history, change system state or publish remotely. Always require approval.
const DESTRUCTIVE_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive|-r\b)/i, label: 'recursive delete' },
  { re: /\bRemove-Item\b[^\n]*-Recurse/i, label: 'recursive delete' },
  { re: /\b(rd|rmdir)\s+\/s\b/i, label: 'recursive delete' },
  { re: /\bdel\s+(\/[a-z]\s+)*\/s\b/i, label: 'recursive delete' },
  { re: /\bgit\s+push\b/i, label: 'remote publication (git push)' },
  { re: /\bgit\s+reset\s+--hard\b/i, label: 'discard changes (git reset --hard)' },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, label: 'delete untracked files (git clean)' },
  { re: /\bgit\s+checkout\s+(--\s+)?\.(\s|$)/i, label: 'discard changes (git checkout .)' },
  { re: /\bgit\s+restore\s+(--staged\s+)?\.(\s|$)/i, label: 'discard changes (git restore .)' },
  { re: /\bgit\s+branch\s+-D\b/i, label: 'force-delete branch' },
  { re: /\bgit\s+(rebase|filter-branch|filter-repo)\b/i, label: 'history rewrite' },
  { re: /\bgit\s+commit\b[^\n]*--amend/i, label: 'history rewrite (amend)' },
  { re: /\bgit\s+stash\s+(drop|clear)\b/i, label: 'delete stash' },
  { re: /\b(npm|pnpm|yarn)\s+publish\b/i, label: 'package publication' },
  { re: /\b(twine|cargo)\s+(upload|publish)\b/i, label: 'package publication' },
  { re: /\bdocker\s+(push|system\s+prune|volume\s+rm)\b/i, label: 'container publication/destruction' },
  { re: /\b(format|diskpart|cipher\s+\/w|bcdedit|shutdown|Restart-Computer|Stop-Computer)\b/i, label: 'system-level change' },
  { re: /\breg\s+(delete|add)\b/i, label: 'registry change' },
  { re: /\bSet-ExecutionPolicy\b/i, label: 'execution policy change' },
  { re: /\b(takeown|icacls|chown\s+-R|chmod\s+-R)\b/i, label: 'permission change' },
  { re: /\b(sudo|runas)\b/i, label: 'privilege elevation' },
  { re: /(curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^\n|]*\|\s*(sh|bash|iex|Invoke-Expression|powershell|pwsh)\b/i, label: 'remote script execution' },
  { re: /\b(Invoke-Expression|iex)\b/i, label: 'dynamic code execution' },
  { re: /\bgh\s+(pr\s+(merge|create)|release\s+create|repo\s+(delete|create))\b/i, label: 'remote publication (GitHub)' },
];

const NETWORK_PATTERNS = /\b(curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm|npm\s+(i|install|ci|add)|pnpm\s+(i|install|add)|yarn\s+(add|install)|pip\s+install|uv\s+(pip|add|sync)|cargo\s+(add|install)|go\s+get|git\s+(clone|fetch|pull)|ssh|scp)\b/i;

/** Shell metacharacters that chain or substitute commands; such commands never match an allowlist entry. */
const CHAINING = /(&&|\|\||;|\||`|\$\(|>\s*[^&]|<\(|\n)/;

export function classifyCommand(command: string): { destructive?: string; network: boolean; chained: boolean } {
  const destructive = DESTRUCTIVE_PATTERNS.find((p) => p.re.test(command))?.label;
  return { destructive, network: NETWORK_PATTERNS.test(command), chained: CHAINING.test(command) };
}

function matchesAllowlist(command: string, allowlist: string[]): boolean {
  const c = command.trim().replace(/\s+/g, ' ');
  return allowlist.some((prefix) => {
    const p = prefix.trim().replace(/\s+/g, ' ');
    if (!p) return false;
    return c === p || c.startsWith(p.endsWith(' ') ? p : `${p} `) || c.toLowerCase() === p.toLowerCase();
  });
}

/**
 * Evaluate a native permission request against a participant's profile. Pure function (unit tested).
 * Order: hard denies → always-ask rules → policy allows → ask.
 */
export function evaluatePolicy(profile: PermissionProfile, req: NativePermissionRequest, ctx: PolicyContext): PolicyResult {
  const paths = resolvePaths(req.paths, ctx.cwd);
  const insideWritable = paths.length > 0 && paths.every((p) => ctx.writableRoots.some((r) => isWithin(p, r)));
  const insideReadable = paths.every((p) => ctx.readableRoots.some((r) => isWithin(p, r)) || ctx.writableRoots.some((r) => isWithin(p, r)));
  const sensitive = paths.some((p) => isSensitivePath(p));

  switch (req.kind) {
    case 'file_read': {
      if (sensitive) return { verdict: 'ask', reason: 'Reading a file that may contain secrets', risk: 'high' };
      if (insideReadable && profile.autoApproveReads) return { verdict: 'allow', reason: 'Read inside the project', risk: 'low' };
      return { verdict: 'ask', reason: insideReadable ? 'Read requires approval for this agent' : 'Read outside the project directory', risk: 'medium' };
    }
    case 'file_write': {
      if (profile.fileWrite === 'none') return { verdict: 'deny', reason: 'This agent is read-only', risk: 'medium' };
      if (paths.length === 0) return { verdict: 'ask', reason: 'File change without a known path', risk: 'medium' };
      if (!insideWritable) return { verdict: 'deny', reason: 'Write outside the agent’s allowed directories', risk: 'high' };
      if (sensitive) return { verdict: 'ask', reason: 'Writing a sensitive file (secrets/credentials)', risk: 'high' };
      return { verdict: 'allow', reason: 'Write inside the agent’s allowed directory', risk: 'low' };
    }
    case 'command': {
      const command = (req.command ?? '').trim();
      if (profile.shell === 'deny') return { verdict: 'deny', reason: 'Shell commands are disabled for this agent', risk: 'medium' };
      if (!command) return { verdict: 'ask', reason: 'Command without visible text', risk: 'medium' };
      const c = classifyCommand(command);
      if (c.destructive) return { verdict: 'ask', reason: `Potentially destructive: ${c.destructive}`, risk: 'high' };
      if (c.network && profile.network === 'deny') return { verdict: 'deny', reason: 'Network access is disabled for this agent', risk: 'medium' };
      if (c.network && profile.network === 'ask') return { verdict: 'ask', reason: 'Command uses the network', risk: 'medium' };
      if (profile.fileWrite === 'none' && /\b(Set-Content|Out-File|Add-Content|New-Item|Copy-Item|Move-Item|mv|cp|touch|mkdir|echo\b[^\n]*>)/i.test(command)) {
        return { verdict: 'ask', reason: 'Read-only agent wants to run a command that may write files', risk: 'medium' };
      }
      if (profile.shell === 'allow') return { verdict: 'allow', reason: 'Shell allowed for this agent', risk: 'low' };
      if (profile.shell === 'allowlist' && !c.chained && matchesAllowlist(command, profile.shellAllowlist)) {
        return { verdict: 'allow', reason: 'Command matches the allowlist', risk: 'low' };
      }
      return { verdict: 'ask', reason: c.chained ? 'Chained/redirected command requires approval' : 'Command is not on the allowlist', risk: 'medium' };
    }
    case 'network': {
      if (profile.network === 'deny') return { verdict: 'deny', reason: 'Network access is disabled for this agent', risk: 'medium' };
      if (profile.network === 'allow') return { verdict: 'allow', reason: 'Network allowed for this agent', risk: 'low' };
      return { verdict: 'ask', reason: 'Network access', risk: 'medium' };
    }
    case 'tool': {
      if (req.toolName.startsWith('mcp__murmur__')) return { verdict: 'allow', reason: 'Murmuration collaboration tool', risk: 'low' };
      if (profile.toolAllowlist.includes('*') || profile.toolAllowlist.includes(req.toolName)) {
        return { verdict: 'allow', reason: 'Tool allowlisted', risk: 'low' };
      }
      return { verdict: 'ask', reason: 'External tool', risk: 'medium' };
    }
    case 'push':
    case 'merge':
    case 'git':
    case 'install':
      return { verdict: 'ask', reason: 'Requires explicit approval', risk: 'high' };
    default:
      return { verdict: 'ask', reason: 'Unclassified permission request', risk: 'medium' };
  }
}

export function grantKey(req: NativePermissionRequest): string {
  if (req.kind === 'command') return `command|${(req.command ?? '').trim().replace(/\s+/g, ' ')}`;
  return `${req.kind}|${req.toolName}|${[...req.paths].sort().join(',')}`;
}
