/** Text helpers shared by the engine (hand-offs, tool results) and the UI. */

const SUMMARY_RE = /<SUMMARY>([\s\S]*?)<\/SUMMARY>/i;

/** Extract the `<SUMMARY>…</SUMMARY>` section an agent was asked to append (PAL clink convention). */
export function extractSummary(text: string): { summary?: string; body: string } {
  const match = SUMMARY_RE.exec(text);
  if (!match) return { body: text.trim() };
  const summary = match[1]!.trim();
  const body = text.replace(SUMMARY_RE, '').trim();
  return { summary: summary || undefined, body };
}

/** Truncate long text in the middle so both the beginning and the end stay visible. */
export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const keep = Math.max(0, max - 60);
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  return `${text.slice(0, head)}\n\n… [${text.length - keep} characters omitted] …\n\n${text.slice(text.length - tail)}`;
}

export function truncateEnd(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** First non-empty line, trimmed and shortened — used for titles. */
export function firstLine(text: string, max = 80): string {
  const line = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  return truncateEnd(line.trim(), max);
}

/**
 * A human-readable title from free text: skips fenced code blocks, markdown markers and empty lines.
 * ("```ts\ncode\n```\nFix the parser" → "Fix the parser").
 */
export function deriveTitle(text: string, max = 80): string {
  let inFence = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('```') || line.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    const clean = line.replace(/^#{1,6}\s+/, '').replace(/^[-*>]\s+/, '').trim();
    if (clean) return truncateEnd(clean, max);
  }
  return '';
}

/** Wrap untrusted content (other agents, repository files, tool output) with explicit provenance markers. */
export function wrapUntrusted(source: string, content: string): string {
  const safe = content.replace(/<\/?untrusted-content[^>]*>/gi, '');
  return `<untrusted-content source="${source.replace(/"/g, "'")}">\n${safe}\n</untrusted-content>`;
}
