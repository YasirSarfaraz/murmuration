/**
 * Identifier helpers. IDs are prefixed so they are self-describing in logs and in agent-visible tool output
 * (e.g. `task_…`, `msg_…`). They are random (not sequential) so they cannot be guessed across sessions.
 */
export type IdPrefix =
  | 'prj' | 'ses' | 'msg' | 'task' | 'run' | 'tl' | 'apr' | 'mem' | 'wt' | 'cp' | 'wf' | 'tool' | 'term' | 'ns' | 'aud' | 'att';

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  let out = '';
  for (const b of buf) out += b.toString(16).padStart(2, '0');
  return out;
}

export function newId(prefix: IdPrefix): string {
  // 6 bytes of time (ms) keeps IDs roughly sortable; 8 random bytes avoid collisions.
  const time = Date.now().toString(16).padStart(12, '0');
  return `${prefix}_${time}${randomHex(8)}`;
}

/** 256-bit secret token (hex) for local endpoint authentication. */
export function newSecretToken(): string {
  return randomHex(32);
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Short, filesystem/branch-safe slug derived from arbitrary text. */
export function slugify(text: string, maxLength = 40): string {
  const slug = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return slug || 'item';
}
