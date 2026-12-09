import { Children, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { cn } from '../lib/format';
import { introDelay } from '../lib/motion';

/**
 * Bento primitives (design language from the bento-ui-motion-grid skill): grey trays holding white inner cards, a few
 * dark emphasis cards, 10 px gaps, radius 22 / 14, and a staggered spring intro where each tray's delay grows with its
 * position (left→right, top→bottom).
 */
/**
 * The staggered intro is a once-per-launch moment (the skill's signature entrance). Product UI should not make
 * people watch it load every time, so later visits render immediately.
 */
let introPlayed = false;

export function Bento({ children, className, columns = 12, rowHeight = 56 }: { children: ReactNode; className?: string; columns?: number; rowHeight?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid) return;
    if (introPlayed) {
      grid.classList.add('bento-static');
      return;
    }
    introPlayed = true;
    const box = grid.getBoundingClientRect();
    for (const el of Array.from(grid.children) as HTMLElement[]) {
      const r = el.getBoundingClientRect();
      const d = introDelay((r.left - box.left) / Math.max(1, box.width), (r.top - box.top) / Math.max(1, Math.min(box.height, 900)));
      el.style.setProperty('--d', `${d.toFixed(3)}s`);
    }
  }, []);
  return (
    <div ref={ref} className={cn('grid gap-[10px]', className)} style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gridAutoRows: `${rowHeight}px` }}>
      {Children.toArray(children)}
    </div>
  );
}

export function Tray({
  children,
  variant = 'tray',
  col = 4,
  row = 2,
  className,
  contentClassName,
  style,
}: {
  children: ReactNode;
  variant?: 'tray' | 'white' | 'dark';
  col?: number;
  row?: number;
  className?: string;
  contentClassName?: string;
  style?: CSSProperties;
}) {
  return (
    <section
      className={cn('bento-in overflow-hidden', variant === 'tray' ? 'tray' : variant === 'white' ? 'tray-white' : 'tray-dark', className)}
      style={{ gridColumn: `span ${col} / span ${col}`, gridRow: `span ${row} / span ${row}`, ...style }}
    >
      <div className={cn('bento-content h-full', contentClassName)}>{children}</div>
    </section>
  );
}

export function InnerCard({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('card', className)}>{children}</div>;
}

export function BentoLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('text-[11px] font-medium text-muted', className)}>{children}</div>;
}

/**
 * Odometer numerals: each digit is a column rolled with the spring easing, staggered left to right by 45 ms (the
 * skill's roll()). Columns are keyed from the right so adding a leading digit does not re-roll the others.
 * On mount the digits roll up from 0.
 */
export function Roll({ value, className }: { value: string | number; className?: string }) {
  const text = String(value);
  const [shown, setShown] = useState(() => text.replace(/\d/g, '0'));
  useEffect(() => {
    // Two frames: the starting position must be styled (painted) before the target is set, or the transition is skipped.
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setShown(text));
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [text]);
  const chars = [...shown];
  return (
    <span className={cn('roll', className)}>
      <span className="sr-only">{text}</span>
      {chars.map((ch, i) => {
        const fromRight = chars.length - i;
        if (/\d/.test(ch)) {
          return (
            <span key={`d${fromRight}`} className="roll-col" aria-hidden>
              <span className="roll-strip" style={{ transform: `translateY(${-Number(ch) * 1.2}em)`, transitionDelay: `${i * 45}ms` }}>
                {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => (
                  <b key={d}>{d}</b>
                ))}
              </span>
            </span>
          );
        }
        return (
          <span key={`c${fromRight}${ch}`} className="roll-char" aria-hidden>
            {ch === ' ' ? ' ' : ch}
          </span>
        );
      })}
    </span>
  );
}

/** "Live" dot with a breathing ring (status colour via currentColor). */
export function LiveDot({ className, tone = 'success' }: { className?: string; tone?: 'success' | 'accent' | 'warn' | 'danger' | 'muted' }) {
  const color = tone === 'success' ? 'text-success bg-success' : tone === 'accent' ? 'text-accent bg-accent' : tone === 'warn' ? 'text-warn bg-warn' : tone === 'danger' ? 'text-danger bg-danger' : 'text-faint bg-faint';
  return <span className={cn('inline-block size-1.5 shrink-0 rounded-full', color, tone !== 'muted' && 'live-ring', className)} />;
}

export function TypingDots({ className }: { className?: string }) {
  return (
    <span className={cn('typing-dots inline-flex items-center gap-[3px]', className)} aria-label="working">
      <i />
      <i />
      <i />
    </span>
  );
}

/** Smooth sparkline (Catmull-Rom → Bézier) with a soft area fill and a ringed end point. Real data only. */
export function Sparkline({ values, width = 260, height = 56, className }: { values: number[]; width?: number; height?: number; className?: string }) {
  const { line, area, end } = useMemo(() => {
    const max = Math.max(1, ...values);
    const n = Math.max(2, values.length);
    const pts = (values.length ? values : [0, 0]).map((v, i) => [(i / (n - 1)) * (width - 8) + 4, height - 6 - (v / max) * (height - 14)] as const);
    let d = `M ${pts[0]![0]} ${pts[0]![1]}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)]!;
      const p1 = pts[i]!;
      const p2 = pts[i + 1]!;
      const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
      const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
      const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
      d += ` C ${c1[0]} ${c1[1]}, ${c2[0]} ${c2[1]}, ${p2[0]} ${p2[1]}`;
    }
    const last = pts[pts.length - 1]!;
    return { line: d, area: `${d} L ${last[0]} ${height} L ${pts[0]![0]} ${height} Z`, end: last };
  }, [values, width, height]);
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className={cn('w-full', className)} preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id="spark-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--accent)" stopOpacity="0.22" />
          <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill="url(#spark-fill)" />
      <path d={line} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      <circle cx={end[0]} cy={end[1]} r="6" fill="var(--accent)" opacity="0.18" />
      <circle cx={end[0]} cy={end[1]} r="3" fill="var(--panel)" stroke="var(--accent)" strokeWidth="2" />
    </svg>
  );
}

/** Quota-style bar (5 px, radius 3) with a label row and rolling percentage. */
export function QuotaBar({ label, percent, accent, hint }: { label: ReactNode; percent: number; accent?: boolean; hint?: ReactNode }) {
  const v = Math.max(0, Math.min(100, percent));
  return (
    <div>
      <div className="flex items-baseline gap-2 text-[12px] font-medium">
        <span className="min-w-0 truncate">{label}</span>
        <span className="ml-auto text-muted">
          <Roll value={`${Math.round(v)}%`} />
        </span>
      </div>
      <div className="mt-1.5 h-[5px] overflow-hidden rounded-[3px] bg-track">
        <div
          className={cn('h-full rounded-[3px] transition-[width] duration-[400ms] ease-[var(--ease-out)]', accent ? 'bg-accent' : v >= 90 ? 'bg-danger' : v >= 70 ? 'bg-warn' : 'bg-fg')}
          style={{ width: `${v}%` }}
        />
      </div>
      {hint && <div className="mt-1 text-[11px] text-faint">{hint}</div>}
    </div>
  );
}
