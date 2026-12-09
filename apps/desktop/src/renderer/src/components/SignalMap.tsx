import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { TERMINAL_TASK_STATES, type Participant, type Task, type TimelineItem } from '@alien/shared';
import { prefersReducedMotion } from '../lib/motion';
import { colorFor, nameFor } from './identity';

/**
 * Agent signal map — Murmuration's signature view of collaboration. Participants are nodes; every pair that exchanged
 * messages is an edge (thicker with more traffic); work in flight (a consultation, delegation or review that has not
 * finished) sends a pulse from requester to assignee. Built only from the session's real timeline and tasks.
 *
 * The map is laid out in the container's real pixel size (not a scaled viewBox), so labels stay at 11px in a small
 * dashboard tray and in the wide session view alike.
 */
interface Edge {
  from: string;
  to: string;
  count: number;
  active: boolean;
}

function useElementSize<T extends Element>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect;
      setSize((s) => (Math.abs(s.width - width) < 1 && Math.abs(s.height - height) < 1 ? s : { width, height }));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size] as const;
}

/** "Codex · Work · reviewer" → { handle: "reviewer", origin: "Codex · Work" }. */
function splitName(full: string) {
  const i = full.lastIndexOf(' · ');
  return i < 0 ? { handle: full, origin: '' } : { handle: full.slice(i + 3), origin: full.slice(0, i) };
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s);

export function SignalMap({ participants, items, tasks, compact }: { participants: Participant[]; items: TimelineItem[]; tasks: Task[]; compact?: boolean }) {
  const reduced = prefersReducedMotion();
  const [ref, size] = useElementSize<HTMLDivElement>();
  const W = Math.max(240, Math.round(size.width));
  const H = compact ? Math.max(120, Math.round(size.height)) : 200;

  const edges = useMemo(() => {
    const ids = new Set(['user', ...participants.map((p) => p.id)]);
    const counts = new Map<string, number>();
    for (const item of items) {
      if (item.data.kind !== 'message') continue;
      const m = item.data.message;
      const from = m.from === 'system' ? 'user' : m.from;
      const to = m.to === 'broadcast' ? undefined : m.to;
      if (!to || from === to || !ids.has(from) || !ids.has(to)) continue;
      const key = `${from}>${to}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const active = new Set(tasks.filter((t) => t.kind !== 'user_turn' && !TERMINAL_TASK_STATES.includes(t.status)).map((t) => `${t.requester === 'system' ? 'user' : t.requester}>${t.assignee}`));
    for (const key of active) if (!counts.has(key)) counts.set(key, 0);
    return [...counts.entries()].map(([key, count]): Edge => {
      const [from, to] = key.split('>') as [string, string];
      return { from, to, count, active: active.has(key) };
    });
  }, [participants, items, tasks]);

  const layout = useMemo(() => {
    // "You" sits at the top; agents spread over a shallow lower arc (stable order = participant order).
    const agents = participants.map((p) => p.id);
    const margin = Math.min(96, W * 0.14);
    const spacing = agents.length > 1 ? (W - 2 * margin) / (agents.length - 1) : W - 2 * margin;
    const lift = Math.min(34, H * 0.16);
    const pos = new Map<string, { x: number; y: number }>([['user', { x: W / 2, y: 32 }]]);
    agents.forEach((id, i) => {
      const t = agents.length === 1 ? 0.5 : i / (agents.length - 1);
      const x = margin + t * (W - 2 * margin);
      pos.set(id, { x, y: H - (compact ? 34 : 50) - Math.sin(Math.PI * t) * lift });
    });
    // About 6.3px per character at 11px: keep neighbouring labels from running into each other.
    const maxChars = Math.max(6, Math.floor(Math.min(spacing, 200) / 6.3));
    return { pos, maxChars };
  }, [participants, W, H, compact]);

  const pathFor = (e: Edge) => {
    const a = layout.pos.get(e.from)!;
    const b = layout.pos.get(e.to)!;
    // Curve each direction to its own side so A→B and B→A stay distinguishable.
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const bend = Math.min(26, len * 0.18);
    return `M ${a.x} ${a.y} Q ${mx - (dy / len) * bend} ${my + (dx / len) * bend} ${b.x} ${b.y}`;
  };

  const max = Math.max(1, ...edges.map((e) => e.count));
  const label = edges.length
    ? `Agent signal map: ${edges.map((e) => `${nameFor(e.from, participants)} to ${nameFor(e.to, participants)}, ${e.count} message${e.count === 1 ? '' : 's'}${e.active ? ', in progress' : ''}`).join('; ')}`
    : 'Agent signal map: no messages yet';

  return (
    <div ref={ref} className={compact ? 'h-full w-full' : 'h-[200px] w-full'}>
      {size.width > 0 && (
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block" role="img" aria-label={label}>
          {edges.map((e) => {
            const d = pathFor(e);
            const color = colorFor(e.from, participants);
            return (
              <g key={`${e.from}>${e.to}`}>
                <path d={d} fill="none" stroke={color} strokeOpacity={e.active ? 0.85 : 0.35} strokeWidth={1.2 + (e.count / max) * 2.6} strokeLinecap="round" />
                {e.active &&
                  (reduced ? (
                    <circle r="4" fill={color} />
                  ) : (
                    <circle r="4" fill={color}>
                      <animateMotion dur="1.6s" repeatCount="indefinite" path={d} calcMode="spline" keyPoints="0;1" keyTimes="0;1" keySplines="0.23 1 0.32 1" />
                    </circle>
                  ))}
              </g>
            );
          })}
          {[...layout.pos.entries()].map(([id, p]) => {
            const color = id === 'user' ? 'var(--fg)' : colorFor(id, participants);
            const busy = edges.some((e) => e.active && e.to === id);
            const full = nameFor(id, participants);
            const { handle, origin } = splitName(full);
            return (
              <g key={id} transform={`translate(${p.x} ${p.y})`}>
                <title>{full}</title>
                {busy && !reduced && <circle r="15" fill="none" stroke={color} strokeOpacity="0.35" className="signal-ring" />}
                <circle r="11" fill="var(--panel)" stroke={color} strokeWidth="2.5" />
                <circle r="4.5" fill={color} />
                {id === 'user' ? (
                  <text y={-18} textAnchor="middle" className="fill-[var(--fg)] text-[11px] font-medium">
                    You
                  </text>
                ) : (
                  <>
                    <text y={27} textAnchor="middle" className="fill-[var(--fg)] text-[11px] font-medium">
                      {clip(handle, layout.maxChars)}
                    </text>
                    {!compact && origin && (
                      <text y={41} textAnchor="middle" className="fill-[var(--fg-muted)] text-[10px]">
                        {clip(origin, layout.maxChars + 2)}
                      </text>
                    )}
                  </>
                )}
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}
