import { truncateEnd, type ApprovalKind, type ToolKind } from '@alien/shared';

/** Helpers that turn provider-native tool calls into readable titles, kinds and file lists. */

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

export function claudeToolKind(name: string): ToolKind {
  if (name.startsWith('mcp__')) return 'mcp';
  switch (name) {
    case 'Read':
    case 'NotebookRead':
    case 'LS':
      return 'read';
    case 'Glob':
    case 'Grep':
    case 'ToolSearch':
      return 'search';
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return 'edit';
    case 'Bash':
    case 'PowerShell':
    case 'BashOutput':
    case 'KillShell':
    case 'Monitor':
      return 'execute';
    case 'WebFetch':
    case 'WebSearch':
      return 'fetch';
    case 'Task':
    case 'Agent':
      return 'agent';
    case 'TodoWrite':
    case 'ExitPlanMode':
      return 'think';
    default:
      return 'other';
  }
}

export function toolFiles(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const o = input as Record<string, unknown>;
  const files = [str(o.file_path), str(o.notebook_path), str(o.path)].filter((f): f is string => Boolean(f));
  return [...new Set(files)];
}

export function claudeToolTitle(name: string, input: unknown): string {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (name.startsWith('mcp__')) {
    const [, server, tool] = name.split('__');
    const target = str(o.agent) ?? str(o.to);
    const what = str(o.question) ?? str(o.title) ?? str(o.content) ?? str(o.instructions) ?? str(o.query);
    if ((server === 'murmur' || server === 'alien') && tool) {
      return truncateEnd(`${tool.replace(/_/g, ' ')}${target ? ` → ${target}` : ''}${what ? `: ${what}` : ''}`, 160);
    }
    return truncateEnd(`${server}/${tool}${what ? `: ${what}` : ''}`, 160);
  }
  const file = str(o.file_path) ?? str(o.notebook_path) ?? str(o.path);
  switch (name) {
    case 'Read':
      return `Read ${file ?? ''}`.trim();
    case 'Write':
      return `Write ${file ?? ''}`.trim();
    case 'Edit':
    case 'MultiEdit':
      return `Edit ${file ?? ''}`.trim();
    case 'Bash':
    case 'PowerShell':
      return truncateEnd(`${name === 'Bash' ? '$' : 'PS>'} ${str(o.command) ?? ''}`, 160);
    case 'Grep':
      return truncateEnd(`Search “${str(o.pattern) ?? ''}”${file ? ` in ${file}` : ''}`, 160);
    case 'Glob':
      return truncateEnd(`Find files ${str(o.pattern) ?? ''}`, 160);
    case 'WebFetch':
      return truncateEnd(`Fetch ${str(o.url) ?? ''}`, 160);
    case 'WebSearch':
      return truncateEnd(`Web search “${str(o.query) ?? ''}”`, 160);
    case 'Task':
    case 'Agent':
      return truncateEnd(`Subagent: ${str(o.description) ?? str(o.prompt) ?? ''}`, 160);
    case 'TodoWrite':
      return 'Update plan';
    default:
      return name;
  }
}

export function summarizeInput(input: unknown, max = 600): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'string') return truncateEnd(input, max);
  try {
    return truncateEnd(JSON.stringify(input, null, 1), max);
  } catch {
    return undefined;
  }
}

export function stringifyToolOutput(content: unknown, max = 4000): string {
  if (typeof content === 'string') return truncateEnd(content, max);
  if (Array.isArray(content)) {
    const parts = content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c && typeof c === 'object') {
          const o = c as Record<string, unknown>;
          if (typeof o.text === 'string') return o.text;
          if (o.type === 'image') return '[image]';
        }
        return '';
      })
      .filter(Boolean);
    return truncateEnd(parts.join('\n'), max);
  }
  if (content && typeof content === 'object') return summarizeInput(content, max) ?? '';
  return '';
}

/** Classify a Claude tool permission request into an approval kind. */
export function claudeApprovalKind(name: string): ApprovalKind {
  const kind = claudeToolKind(name);
  switch (kind) {
    case 'execute':
      return 'command';
    case 'edit':
      return 'file_write';
    case 'read':
    case 'search':
      return 'file_read';
    case 'fetch':
      return 'network';
    case 'mcp':
      return 'tool';
    default:
      return 'other';
  }
}
