export function cn(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

export function timeAgo(iso?: string): string {
  if (!iso) return '';
  const diff = Date.now() - Date.parse(iso);
  const s = Math.round(diff / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

export function clock(iso?: string): string {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function duration(fromIso?: string, toIso?: string): string {
  if (!fromIso) return '';
  const ms = (toIso ? Date.parse(toIso) : Date.now()) - Date.parse(fromIso);
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function resetIn(iso?: string): string {
  if (!iso) return '';
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'resets now';
  // Round once to whole minutes, then split, so 4 h 59.6 m reads "5h", never "4h 60m".
  const total = Math.max(1, Math.round(ms / 60_000));
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  if (d >= 1) return `resets in ${d}d${h ? ` ${h}h` : ''}`;
  if (h >= 1) return `resets in ${h}h${m ? ` ${m}m` : ''}`;
  return `resets in ${m}m`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function initials(name: string): string {
  const parts = name.replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase();
}

export const MODE_INFO: Record<string, { label: string; description: string }> = {
  single: { label: 'Single agent', description: 'One agent does the whole task; collaboration tools are off.' },
  lead_workers: { label: 'Lead & workers', description: 'The primary agent works itself and consults or delegates when it adds value.' },
  parallel: { label: 'Parallel', description: 'Several agents work at the same time, writers in isolated worktrees.' },
  debate: { label: 'Debate', description: 'Agents analyse independently, critique each other and revise.' },
  consensus: { label: 'Consensus', description: 'Agents propose solutions; a judge decides on evidence, not votes.' },
  review: { label: 'Implement & review', description: 'One agent implements, another reviews; fixes until approved.' },
  automatic: { label: 'Automatic', description: 'Picks a strategy from the task, available agents and budgets.' },
  custom: { label: 'Custom workflow', description: 'Runs a workflow you designed in the Workflow builder.' },
};

export const ROLE_LABEL: Record<string, string> = {
  lead: 'Lead',
  worker: 'Worker',
  consultant: 'Consultant',
  reviewer: 'Reviewer',
  judge: 'Judge',
};

export const MESSAGE_TYPE_LABEL: Record<string, string> = {
  user: 'Message',
  delegation: 'Delegation',
  consultation: 'Consultation',
  question: 'Question',
  response: 'Response',
  progress: 'Progress',
  review_request: 'Review request',
  review_feedback: 'Review feedback',
  disagreement: 'Disagreement',
  clarification: 'Clarification',
  completion: 'Completed',
  error: 'Error',
  cancellation: 'Cancelled',
  system: 'System',
};
