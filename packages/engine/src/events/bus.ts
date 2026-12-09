import type { EngineEvent } from '@alien/shared';

type Listener = (event: EngineEvent) => void;

/** In-process typed event bus. UI connections subscribe and forward events over WebSocket. */
export class EventBus {
  private readonly listeners = new Set<Listener>();

  emit(event: EngineEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A faulty subscriber must not break event delivery to others.
      }
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get size(): number {
    return this.listeners.size;
  }
}
