import type { BackoffPolicy } from "@/domain/shared/backoff";
import type { Clock, EventPublisher, UnitOfWork } from "../ports";
import type { Logger, Metrics } from "../observability";

export interface PublishOutboxResult {
  claimed: number;
  published: number;
  failed: number;
}

/**
 * Publishes due outbox messages.
 *
 * Each batch is claimed with FOR UPDATE SKIP LOCKED inside a transaction, so
 * N publishers on N instances work on disjoint rows. A message is marked
 * published only after the broker acknowledged it, and that mark commits
 * with the batch. If the process dies between "broker ack" and COMMIT, the
 * row stays unpublished and another publisher sends it again: delivery is
 * at-least-once, never at-most-once. Duplicates carry the same eventId.
 */
export class PublishOutbox {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly metrics: Metrics,
    private readonly options: { batchSize: number; backoff: BackoffPolicy },
  ) {}

  async publishBatch(): Promise<PublishOutboxResult> {
    return this.uow.run(async (store) => {
      const now = this.clock.now();
      const messages = await store.claimDueOutbox(now, this.options.batchSize);
      let published = 0;
      let failed = 0;

      await Promise.all(
        messages.map(async (message) => {
          try {
            await this.publisher.publish(message);
            message.markPublished(this.clock.now());
            published += 1;
          } catch (error) {
            failed += 1;
            message.scheduleRetry(now, error instanceof Error ? error.message : String(error), this.options.backoff);
            this.metrics.retry("outbox");
            this.logger.warn("outbox publish failed; scheduled retry", {
              eventId: message.id,
              eventType: message.eventType,
              attempts: message.attempts,
              nextAttemptAt: message.nextAttemptAt?.toISOString(),
            });
          }
          store.saveOutbox(message);
        }),
      );

      return { claimed: messages.length, published, failed };
    });
  }
}
