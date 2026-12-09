import { redactSecrets, truncateMiddle, type Participant, type TimelineItem } from '@alien/shared';
import type { Store } from '../persistence/store.js';

/**
 * Shareable session export (Markdown or a standalone HTML page): participants, the conversation, inter-agent
 * traffic, tasks, approvals, tests and diffs. Every text passes through secret redaction; reasoning is left out.
 */

type Block =
  | { t: 'heading'; text: string; meta?: string }
  | { t: 'text'; text: string }
  | { t: 'note'; text: string }
  | { t: 'code'; lang: string; text: string }
  | { t: 'list'; items: string[] };

const time = (iso: string) => iso.slice(11, 16);

function blocksFor(item: TimelineItem, name: (id: string) => string): Block[] {
  const d = item.data;
  switch (d.kind) {
    case 'message': {
      const m = d.message;
      const label = m.type === 'user' ? 'Message' : m.type.replace(/_/g, ' ');
      return [{ t: 'heading', text: `${name(m.from)} → ${name(m.to)}`, meta: `${label} · ${time(m.createdAt)}` }, { t: 'text', text: m.summary && m.type !== 'user' ? `${m.summary}\n\n${m.content}` : m.content }];
    }
    case 'agent_output':
      return d.text.trim() ? [{ t: 'heading', text: name(item.actor), meta: `${d.recipient ? `answering ${name(d.recipient)} · ` : ''}${time(item.createdAt)}` }, { t: 'text', text: d.text }] : [];
    case 'tool':
      return [{ t: 'note', text: `${name(item.actor)} used ${d.title} (${d.status})` }];
    case 'task':
      return [
        {
          t: 'note',
          text: `Task · ${d.task.kind.replace('_', ' ')} · ${name(d.task.requester)} → ${name(d.task.assignee)}: ${d.task.title} — ${d.task.status}${d.task.resultSummary ? `\nSummary: ${d.task.resultSummary}` : ''}`,
        },
      ];
    case 'approval': {
      const a = d.approval;
      return [{ t: 'note', text: `Approval (${a.kind}, ${a.risk} risk) for ${name(a.participantId)}: ${a.title} — ${a.status}${a.decision ? ` (${a.decision.replace('_', ' ')})` : ''}` }];
    }
    case 'status':
      return [{ t: 'note', text: d.text }];
    case 'plan':
      return [{ t: 'list', items: d.entries.map((e) => `[${e.status === 'completed' ? 'x' : ' '}] ${e.content}`) }];
    case 'test': {
      const tail = d.output.split(/\r?\n/).slice(-30).join('\n');
      return [
        { t: 'note', text: `Test: ${d.command} → ${d.passed ? 'PASSED' : `FAILED (exit ${d.exitCode ?? '?'})`} in ${Math.round(d.durationMs / 1000)} s` },
        { t: 'code', lang: 'text', text: tail },
      ];
    }
    case 'diff':
      return [
        { t: 'note', text: `Changes: ${d.title} — ${d.files.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(', ')}` },
        ...(d.patch ? [{ t: 'code' as const, lang: 'diff', text: truncateMiddle(d.patch, 12_000) }] : []),
      ];
    default:
      return [];
  }
}

export function exportSession(store: Store, sessionId: string, format: 'markdown' | 'html'): { fileName: string; content: string } {
  const session = store.getSession(sessionId);
  if (!session) throw new Error('Session not found');
  const project = store.getProject(session.projectId);
  const participants = store.listParticipants(sessionId);
  const byId = new Map<string, Participant>(participants.map((p) => [p.id, p]));
  const name = (id: string) => (id === 'user' ? 'You' : id === 'system' ? 'Murmuration' : id === 'broadcast' ? 'Everyone' : (byId.get(id)?.displayName ?? id));
  const blocks: Block[] = [];
  for (const item of store.listTimeline(sessionId)) blocks.push(...blocksFor(item, name));
  const clean = (s: string) => redactSecrets(s);
  const header = {
    title: session.title,
    lines: [
      `Project: ${project?.name ?? session.projectId}`,
      `Mode: ${session.mode.replace('_', ' ')} · created ${session.createdAt.slice(0, 16).replace('T', ' ')} UTC`,
      `Participants: ${participants.map((p) => `${p.displayName} (${p.role}${p.id === session.primaryParticipantId ? ', primary' : ''})`).join(', ')}`,
      'Exported from Murmuration. Secrets were redacted; agent reasoning is not included.',
    ],
  };
  const safeName = session.title.replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').slice(0, 60) || 'session';

  if (format === 'markdown') {
    const fence = (text: string) => {
      let f = '```';
      while (text.includes(f)) f += '`';
      return f;
    };
    const out: string[] = [`# ${clean(header.title)}`, '', ...header.lines.map((l) => `- ${clean(l)}`), ''];
    for (const b of blocks) {
      if (b.t === 'heading') out.push(`### ${clean(b.text)}`, b.meta ? `_${clean(b.meta)}_` : '', '');
      else if (b.t === 'text') out.push(clean(b.text), '');
      else if (b.t === 'note') out.push(...clean(b.text).split('\n').map((l) => `> ${l}`), '');
      else if (b.t === 'list') out.push(...b.items.map((i) => `- ${clean(i)}`), '');
      else {
        const f = fence(b.text);
        out.push(`${f}${b.lang}`, clean(b.text), f, '');
      }
    }
    return { fileName: `${safeName}.md`, content: out.join('\n') };
  }

  const esc = (s: string) => clean(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const body = blocks
    .map((b) => {
      if (b.t === 'heading') return `<h3>${esc(b.text)}${b.meta ? ` <small>${esc(b.meta)}</small>` : ''}</h3>`;
      if (b.t === 'text') return `<div class="text">${esc(b.text).replace(/\n/g, '<br>')}</div>`;
      if (b.t === 'note') return `<div class="note">${esc(b.text).replace(/\n/g, '<br>')}</div>`;
      if (b.t === 'list') return `<ul>${b.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`;
      return `<pre><code>${esc(b.text)}</code></pre>`;
    })
    .join('\n');
  const content = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(header.title)} · Murmuration</title>
<style>
body{font:14px/1.6 Inter,"Segoe UI",system-ui,sans-serif;color:#141416;background:#f7f7f5;margin:0;padding:40px 16px}
main{max-width:820px;margin:0 auto}h1{font-size:26px;letter-spacing:-.02em;margin:0 0 8px}
.meta{color:#5c5c58;font-size:13px;margin:0 0 28px;padding:12px 16px;background:#eeeeea;border-radius:14px}
h3{font-size:14px;margin:22px 0 4px}h3 small{font-weight:400;color:#6b6b67;margin-left:6px}
.text{background:#fff;border-radius:14px;padding:12px 16px;box-shadow:0 1px 2px rgba(20,20,30,.06),0 4px 14px rgba(20,20,30,.05)}
.note{color:#3d3d3a;font-size:13px;margin:10px 0;padding:8px 12px;border:1px solid #e3e3de;border-radius:10px;background:#fbfbfa}
pre{background:#141416;color:#f2f2ef;border-radius:12px;padding:12px 14px;overflow:auto;font:12px/1.5 "JetBrains Mono",Consolas,monospace}
::selection{background:#eef2ff}
</style></head>
<body><main><h1>${esc(header.title)}</h1><div class="meta">${header.lines.map(esc).join('<br>')}</div>
${body}
</main></body></html>
`;
  return { fileName: `${safeName}.html`, content };
}
