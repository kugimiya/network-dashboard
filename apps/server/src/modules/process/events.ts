import { EventEmitter } from 'node:events';
import type { ProcessEvent } from '@nd/shared';

/** In-process fan-out for runtime status and log events (consumed by the SSE route). */
export class ProcessEvents {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit(event: ProcessEvent): void {
    this.emitter.emit('event', event);
  }

  subscribe(listener: (event: ProcessEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => {
      this.emitter.off('event', listener);
    };
  }
}
