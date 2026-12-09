/**
 * Motion language adapted from the "bento-ui-motion-grid" skill (bento-ui-motion-skill.vercel.app):
 * the same timing functions, ported verbatim, and exposed to CSS as `linear()` easings so live UI transitions use
 * exactly the curves the skill renders frame by frame.
 *
 *   spring – damped spring FROM REST (zeta ≈ 0.55, ~12 % overshoot), normalised so p=1 is exactly 1.
 *            For anything that travels: knobs, digits, cards, popovers.
 *   soft   – critically damped, no overshoot, zero start velocity. Crossfades, theme flips, stack pushes, resets.
 *   expo   – ease-out-expo. Opacity reveals only (never large colour areas: reads as a flash).
 *   io     – quintic in-out for long travel.
 */
export const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));

export const expo = (p: number) => (p <= 0 ? 0 : p >= 1 ? 1 : (1 - Math.pow(2, -10 * p)) / (1 - Math.pow(2, -10)));

const springRaw = (p: number) => 1 - Math.exp(-6.5 * p) * (Math.cos(9.86 * p) + (6.5 / 9.86) * Math.sin(9.86 * p));
export const spring = (p: number) => (p <= 0 ? 0 : p >= 1 ? 1 : springRaw(p) / springRaw(1));

const softRaw = (q: number) => 1 - Math.exp(-7 * q) * (1 + 7 * q);
export const soft = (p: number) => (p <= 0 ? 0 : p >= 1 ? 1 : softRaw(p) / softRaw(1));

export const io = (p: number) => {
  const x = clamp(p);
  return x < 0.5 ? 16 * x ** 5 : 1 - Math.pow(-2 * x + 2, 5) / 2;
};

/** Sample a timing function into a CSS `linear()` easing. */
export function cssLinear(fn: (p: number) => number, samples = 64): string {
  const points: string[] = [];
  for (let i = 0; i <= samples; i++) {
    const p = i / samples;
    points.push(`${fn(p).toFixed(4)} ${(p * 100).toFixed(2)}%`);
  }
  return `linear(${points.join(', ')})`;
}

/** Skill intro stagger: delay grows with a card's position (left→right, top→bottom). Seconds. */
export function introDelay(xRatio: number, yRatio: number): number {
  return 0.12 + clamp(xRatio) * 0.55 + clamp(yRatio) * 0.38;
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/** Inject the easing variables once at startup. */
export function installMotion(): void {
  if (document.getElementById('alien-motion')) return;
  const style = document.createElement('style');
  style.id = 'alien-motion';
  style.textContent = `:root{--ease-spring:${cssLinear(spring)};--ease-soft:${cssLinear(soft)};--ease-expo:${cssLinear(expo, 40)};--ease-io:${cssLinear(io, 40)}}`;
  document.head.appendChild(style);
}

/** Run a DOM update as a soft crossfade (View Transitions API) when available and motion is allowed. */
export function crossfade(update: () => void): void {
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  if (!doc.startViewTransition || prefersReducedMotion()) {
    update();
    return;
  }
  doc.startViewTransition(update);
}
