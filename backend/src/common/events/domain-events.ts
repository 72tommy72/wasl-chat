import { Injectable, Optional } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { ErrorReporter } from '../../observability/error-reporter';
import type { DomainEventMap } from './domain-event-map';

type Handler<K extends keyof DomainEventMap> = (payload: DomainEventMap[K]) => void | Promise<void>;
type AnyHandler = (payload: never) => void | Promise<void>;

/**
 * In-process, typed publish/subscribe for domain events ("message created", "session revoked").
 *
 * It decouples side effects (realtime fan-out, notifications, cache invalidation) from the
 * services that change state. Contract:
 * - publish only after the change is committed, so subscribers never see uncommitted state;
 * - delivery is asynchronous and fire-and-forget: a failing subscriber is logged and never fails
 *   the publisher's request;
 * - work that must survive a crash goes through a durable BullMQ job, which a subscriber can enqueue.
 */
@Injectable()
export class DomainEvents {
  private readonly handlers = new Map<keyof DomainEventMap, Set<AnyHandler>>();

  constructor(
    private readonly logger: PinoLogger,
    @Optional() private readonly reporter?: ErrorReporter,
  ) {
    this.logger.setContext(DomainEvents.name);
  }

  on<K extends keyof DomainEventMap>(event: K, handler: Handler<K>): () => void {
    let set = this.handlers.get(event);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  publish<K extends keyof DomainEventMap>(event: K, payload: DomainEventMap[K]): void {
    const set = this.handlers.get(event);
    if (set === undefined || set.size === 0) return;
    for (const handler of set) {
      setImmediate(() => {
        void this.invoke(event, handler as Handler<K>, payload);
      });
    }
  }

  private async invoke<K extends keyof DomainEventMap>(
    event: K,
    handler: Handler<K>,
    payload: DomainEventMap[K],
  ): Promise<void> {
    try {
      await handler(payload);
    } catch (error: unknown) {
      this.logger.error({ err: error, event }, 'Domain event handler failed');
      this.reporter?.report(error, { source: 'event', event });
    }
  }
}
