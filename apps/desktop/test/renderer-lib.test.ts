import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { duration, resetIn } from '../src/renderer/src/lib/format';
import { cssLinear, expo, introDelay, io, soft, spring } from '../src/renderer/src/lib/motion';

describe('motion timing functions (ported from the bento-ui-motion-grid skill)', () => {
  const samples = Array.from({ length: 1001 }, (_, i) => i / 1000);

  it('all curves start at 0 and land exactly on 1', () => {
    for (const fn of [spring, soft, expo, io]) {
      expect(fn(0)).toBe(0);
      expect(fn(1)).toBe(1);
      expect(fn(-0.5)).toBe(0);
      expect(fn(1.5)).toBe(1);
    }
  });

  it('spring overshoots by roughly 12 % and settles (zeta ≈ 0.55, from rest)', () => {
    const peak = Math.max(...samples.map(spring));
    expect(peak).toBeGreaterThan(1.08);
    expect(peak).toBeLessThan(1.16);
    // From rest: the first step is small (no velocity jump at p = 0).
    expect(spring(0.01)).toBeLessThan(0.01);
  });

  it('soft is critically damped: monotonic, never overshoots', () => {
    let prev = 0;
    for (const p of samples) {
      const v = soft(p);
      expect(v).toBeGreaterThanOrEqual(prev - 1e-12);
      expect(v).toBeLessThanOrEqual(1 + 1e-12);
      prev = v;
    }
  });

  it('expo is front-loaded and io is symmetric', () => {
    expect(expo(0.2)).toBeGreaterThan(0.7);
    expect(io(0.5)).toBeCloseTo(0.5, 10);
    expect(io(0.25) + io(0.75)).toBeCloseTo(1, 10);
  });

  it('cssLinear samples a curve into a valid CSS linear() easing', () => {
    const css = cssLinear(spring, 8);
    expect(css.startsWith('linear(0.0000 0.00%,')).toBe(true);
    expect(css.endsWith('1.0000 100.00%)')).toBe(true);
    expect(css.split(',').length).toBe(9);
  });

  it('intro delay grows left→right and top→bottom like the skill (0.12 s … 1.05 s)', () => {
    expect(introDelay(0, 0)).toBeCloseTo(0.12, 10);
    expect(introDelay(1, 1)).toBeCloseTo(1.05, 10);
    expect(introDelay(0.5, 0)).toBeLessThan(introDelay(1, 0));
    expect(introDelay(0, 0.5)).toBeLessThan(introDelay(0, 1));
  });
});

describe('formatters', () => {
  const NOW = Date.parse('2026-12-08T12:00:00Z');
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  const at = (ms: number) => new Date(NOW + ms).toISOString();

  it('resetIn never prints 60 minutes and rounds across unit boundaries', () => {
    expect(resetIn(at(4 * 3_600_000 + 59.7 * 60_000))).toBe('resets in 5h');
    expect(resetIn(at(4 * 3_600_000 + 30 * 60_000))).toBe('resets in 4h 30m');
    expect(resetIn(at(59.6 * 60_000))).toBe('resets in 1h');
    expect(resetIn(at(20_000))).toBe('resets in 1m');
    expect(resetIn(at(3 * 86_400_000 + 5 * 3_600_000))).toBe('resets in 3d 5h');
    expect(resetIn(at(-1000))).toBe('resets now');
    expect(resetIn(undefined)).toBe('');
    expect(resetIn('not a date')).toBe('');
  });

  it('duration scales from ms to hours', () => {
    expect(duration(at(0), at(450))).toBe('450 ms');
    expect(duration(at(0), at(42_000))).toBe('42s');
    expect(duration(at(0), at(125_000))).toBe('2m 5s');
    expect(duration(at(0), at(2 * 3_600_000 + 7 * 60_000))).toBe('2h 7m');
  });
});
