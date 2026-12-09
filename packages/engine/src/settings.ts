import { DEFAULT_APP_SETTINGS, type AppSettings } from '@alien/shared';
import type { Store } from './persistence/store.js';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) return (patch === undefined ? base : (patch as T));
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in base)) continue; // ignore unknown keys
    const b = (base as Record<string, unknown>)[k];
    out[k] = isPlainObject(b) && isPlainObject(v) ? deepMerge(b, v) : v;
  }
  return out as T;
}

/** Application settings stored in SQLite and merged over defaults (unknown keys are ignored). */
export class SettingsService {
  constructor(private readonly store: Store) {}

  get(): AppSettings {
    const stored = this.store.getSetting<Record<string, unknown>>('app', {});
    const merged = deepMerge(DEFAULT_APP_SETTINGS, stored);
    merged.telemetry = false;
    return merged;
  }

  update(patch: Record<string, unknown>): AppSettings {
    const next = deepMerge(this.get(), patch);
    next.telemetry = false;
    next.maxConcurrentRuns = Math.min(16, Math.max(1, Number(next.maxConcurrentRuns) || 1));
    next.maxConcurrentRunsPerProvider = Math.min(16, Math.max(1, Number(next.maxConcurrentRunsPerProvider) || 1));
    this.store.setSetting('app', next);
    this.store.audit('user', 'settings.update', undefined, { keys: Object.keys(patch) });
    return next;
  }
}
