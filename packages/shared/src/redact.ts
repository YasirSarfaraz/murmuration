/**
 * Secret redaction. Applied to logs, run transcripts, inter-agent hand-offs and anything persisted from provider
 * output. This is pattern-based defense in depth, not a guarantee that no secret can ever pass.
 */

const REDACTED = '[REDACTED]';

interface Rule {
  name: string;
  pattern: RegExp;
  /** Replacement; `$1` etc. refer to capture groups that are safe to keep (e.g. key names). */
  replace: string;
}

const RULES: Rule[] = [
  // PEM private keys (any type)
  {
    name: 'private-key',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: `-----BEGIN PRIVATE KEY-----${REDACTED}-----END PRIVATE KEY-----`,
  },
  // Anthropic / OpenAI / generic "sk-" style keys
  { name: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g, replace: REDACTED },
  { name: 'openai-key', pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, replace: REDACTED },
  // Google API keys
  { name: 'google-key', pattern: /\bAIza[0-9A-Za-z_-]{30,}/g, replace: REDACTED },
  // GitHub tokens
  { name: 'github-token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g, replace: REDACTED },
  { name: 'github-pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{40,}/g, replace: REDACTED },
  // Slack tokens
  { name: 'slack-token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: REDACTED },
  // AWS access key ids
  { name: 'aws-key-id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: REDACTED },
  // JWTs
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: REDACTED },
  // Authorization headers / bearer tokens
  { name: 'bearer', pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, replace: `$1 ${REDACTED}` },
  // URL userinfo (https://user:pass@host)
  { name: 'url-userinfo', pattern: /([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, replace: `$1${REDACTED}@` },
  // key = "quoted value with spaces" for obviously secret names
  {
    name: 'assignment-quoted',
    pattern:
      /\b([A-Za-z0-9_.-]*(?:api[_-]?key|secret|password|passwd|token|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(["'])(?!\[REDACTED\])([^"'\r\n]{4,}?)\3/gi,
    replace: `$1$2$3${REDACTED}$3`,
  },
  // key=value / key: value assignments of obviously secret names (scheme words and redacted values are kept)
  {
    name: 'assignment',
    pattern:
      /\b([A-Za-z0-9_.-]*(?:api[_-]?key|secret|password|passwd|token|access[_-]?key|private[_-]?key|client[_-]?secret|auth)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(?!(?:Bearer|Basic|Token|Digest)\b)(?!\[REDACTED\])(["']?)[^\s"'&,;]{6,}\3/gi,
    replace: `$1$2$3${REDACTED}$3`,
  },
  // Long hex secrets following a secret-ish flag: --token abc..., --api-key=...
  {
    name: 'flag',
    pattern: /(--?(?:token|api-key|apikey|password|secret|auth-token|access-token)(?:\s+|=))(["']?)[^\s"']{6,}\2/gi,
    replace: `$1$2${REDACTED}$2`,
  },
];

export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = input;
  for (const rule of RULES) out = out.replace(rule.pattern, rule.replace);
  return out;
}

/** Deeply redact string values in a JSON-like structure (returns a new value). */
export function redactDeep<T>(value: T, depth = 0): T {
  if (depth > 12) return value;
  if (typeof value === 'string') return redactSecrets(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(authorization|cookie|set-cookie|password|token|apiKey|api_key|secret|accessToken|refreshToken|access_token|refresh_token|id_token)$/i.test(k)) {
        out[k] = typeof v === 'string' && v.length > 0 ? REDACTED : v;
      } else {
        out[k] = redactDeep(v, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}

/** Mask an e-mail-like account label for display: "jane.doe@example.com" → "j•••e@example.com". */
export function maskAccount(account: string | undefined | null): string | undefined {
  if (!account) return undefined;
  const at = account.indexOf('@');
  if (at <= 0) return account.length <= 4 ? '••••' : `${account[0]}•••${account[account.length - 1]}`;
  const local = account.slice(0, at);
  const domain = account.slice(at);
  const maskedLocal = local.length <= 2 ? `${local[0]}•` : `${local[0]}•••${local[local.length - 1]}`;
  return maskedLocal + domain;
}

/** File names that must never be auto-attached to an inter-agent hand-off. */
export function isSensitivePath(path: string): boolean {
  const p = path.replace(/\\/g, '/').toLowerCase();
  const base = p.split('/').pop() ?? p;
  return (
    base === '.env' ||
    base.startsWith('.env.') ||
    base.endsWith('.pem') ||
    base.endsWith('.key') ||
    base.endsWith('.pfx') ||
    base.endsWith('.p12') ||
    base === 'id_rsa' ||
    base === 'id_ed25519' ||
    base === '.npmrc' ||
    base === '.pypirc' ||
    base === 'credentials' ||
    base === 'credentials.json' ||
    base === '.credentials.json' ||
    base === 'auth.json' ||
    base === 'oauth_creds.json' ||
    p.includes('/.ssh/') ||
    p.includes('/.aws/') ||
    p.includes('/.claude/') ||
    p.includes('/.codex/') ||
    p.includes('/.gemini/')
  );
}
