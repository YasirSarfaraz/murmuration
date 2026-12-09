/**
 * Concurrency limits for agent turns: global, per provider and per session. A run that is blocked in a synchronous
 * wait on another agent releases its slot (suspend) so limits cannot deadlock delegation chains.
 */
export interface SchedulerLimits {
  global: () => number;
  perProvider: () => number;
  perSession: (sessionId: string) => number;
}

interface Slot {
  runId: string;
  sessionId: string;
  providerId: string;
  suspended: boolean;
}

interface Waiter {
  sessionId: string;
  providerId: string;
  runId: string;
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
}

export class Scheduler {
  private readonly slots = new Map<string, Slot>();
  private readonly waiters: Waiter[] = [];

  constructor(private readonly limits: SchedulerLimits) {}

  private counts(sessionId: string, providerId: string): { global: number; provider: number; session: number } {
    let global = 0;
    let provider = 0;
    let session = 0;
    for (const s of this.slots.values()) {
      if (s.suspended) continue;
      global++;
      if (s.providerId === providerId) provider++;
      if (s.sessionId === sessionId) session++;
    }
    return { global, provider, session };
  }

  private fits(sessionId: string, providerId: string): boolean {
    const c = this.counts(sessionId, providerId);
    return c.global < this.limits.global() && c.provider < this.limits.perProvider() && c.session < this.limits.perSession(sessionId);
  }

  /** Wait for a slot. Resolves immediately when limits allow. */
  acquire(runId: string, sessionId: string, providerId: string, signal?: AbortSignal): Promise<void> {
    if (this.fits(sessionId, providerId)) {
      this.slots.set(runId, { runId, sessionId, providerId, suspended: false });
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { sessionId, providerId, runId, resolve, reject, signal };
      this.waiters.push(waiter);
      signal?.addEventListener(
        'abort',
        () => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new Error('cancelled while queued'));
        },
        { once: true },
      );
    });
  }

  release(runId: string): void {
    this.slots.delete(runId);
    this.drain();
  }

  suspend(runId: string): void {
    const slot = this.slots.get(runId);
    if (slot && !slot.suspended) {
      slot.suspended = true;
      this.drain();
    }
  }

  resume(runId: string): void {
    const slot = this.slots.get(runId);
    if (slot) slot.suspended = false;
  }

  queued(sessionId?: string): number {
    return sessionId ? this.waiters.filter((w) => w.sessionId === sessionId).length : this.waiters.length;
  }

  active(): number {
    let n = 0;
    for (const s of this.slots.values()) if (!s.suspended) n++;
    return n;
  }

  private drain(): void {
    for (let i = 0; i < this.waiters.length; ) {
      const w = this.waiters[i]!;
      if (this.fits(w.sessionId, w.providerId)) {
        this.waiters.splice(i, 1);
        this.slots.set(w.runId, { runId: w.runId, sessionId: w.sessionId, providerId: w.providerId, suspended: false });
        w.resolve();
      } else {
        i++;
      }
    }
  }
}
