import type { CSSProperties } from 'react';
import type { Participant, ParticipantStatus, SessionStatus } from '@alien/shared';
import { PROVIDER_COLORS } from '@alien/shared';
import { cn, initials } from '../lib/format';

export function colorFor(actor: string, participants?: Participant[]): string {
  if (actor === 'user') return PROVIDER_COLORS.user!;
  if (actor === 'system') return PROVIDER_COLORS.system!;
  return participants?.find((p) => p.id === actor)?.color ?? PROVIDER_COLORS[actor] ?? '#94a3b8';
}

export function nameFor(actor: string, participants?: Participant[]): string {
  if (actor === 'user') return 'You';
  if (actor === 'system') return 'Murmuration';
  if (actor === 'broadcast') return 'Everyone';
  return participants?.find((p) => p.id === actor)?.displayName ?? actor;
}

export function AgentAvatar({ actor, participants, size = 28, busy }: { actor: string; participants?: Participant[]; size?: number; busy?: boolean }) {
  const color = colorFor(actor, participants);
  const label = actor === 'user' ? 'You' : actor === 'system' ? 'AI' : initials(nameFor(actor, participants));
  return (
    <span
      className={cn('agent-ink inline-flex shrink-0 items-center justify-center rounded-full font-semibold', busy && 'pulse')}
      style={
        {
          width: size,
          height: size,
          fontSize: Math.max(9, size * 0.36),
          background: `${color}22`,
          '--agent': color,
          boxShadow: `inset 0 0 0 1px ${color}55`,
        } as CSSProperties
      }
    >
      {label}
    </span>
  );
}

/** `short` shows just the participant handle when the display name carries one ("Codex · reviewer" → "reviewer"). */
export function AgentChip({ actor, participants, className, short }: { actor: string; participants?: Participant[]; className?: string; short?: boolean }) {
  const color = colorFor(actor, participants);
  const full = nameFor(actor, participants);
  const label = short && full.includes(' · ') ? full.slice(full.lastIndexOf(' · ') + 3) : full;
  return (
    <span className={cn('agent-ink inline-flex min-w-0 items-center gap-1.5 font-medium whitespace-nowrap', className)} style={{ '--agent': color } as CSSProperties} title={full}>
      <span className="size-1.5 shrink-0 rounded-full" style={{ background: color }} />
      <span className="truncate">{label}</span>
    </span>
  );
}

const STATUS_COLOR: Record<string, string> = {
  idle: 'bg-faint',
  working: 'bg-accent',
  running: 'bg-accent',
  waiting: 'bg-info',
  blocked: 'bg-warn',
  waiting_approval: 'bg-warn',
  paused: 'bg-info',
  interrupted: 'bg-warn',
  error: 'bg-danger',
  offline: 'bg-border-strong',
};

export function StatusDot({ status, className }: { status: ParticipantStatus | SessionStatus | string; className?: string }) {
  const active = status === 'working' || status === 'running';
  return <span className={cn('inline-block size-2 shrink-0 rounded-full', STATUS_COLOR[status] ?? 'bg-faint', active && 'pulse', className)} title={status} />;
}
