import { WagerTransactionStatus } from "@/domain/wagering/wager-transaction";
import { ConcurrentWriteError } from "../errors";
import type { Clock, UnitOfWork } from "../ports";
import type { Logger, Metrics } from "../observability";
import type { WagerApplier } from "./wager-applier";

export interface PendingReferenceRunResult {
  scanned: number;
  resolved: number;
  rescheduled: number;
  rejected: number;
  skipped: number;
}

/**
 * Scheduled worker for out-of-order references.
 *
 * For every due PENDING_REFERENCE transaction, in its own SQL transaction:
 * lock the wallet FIRST (same lock order as the submission path, so the two
 * can never deadlock), then the transaction row with SKIP LOCKED (another
 * worker already on it → skip), re-check it is still pending and due, and
 * re-apply it. The applier either processes it, schedules the next attempt
 * (exponential backoff) or rejects it once the retry budget is exhausted.
 */
export class ProcessPendingReferences {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly applier: WagerApplier,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly metrics: Metrics,
    private readonly batchSize: number,
  ) {}

  async runOnce(): Promise<PendingReferenceRunResult> {
    const due = await this.uow.run((store) => store.findDuePendingReferences(this.clock.now(), this.batchSize));
    const result: PendingReferenceRunResult = { scanned: due.length, resolved: 0, rescheduled: 0, rejected: 0, skipped: 0 };

    for (const { id, walletId } of due) {
      try {
        const outcome = await this.retryOne(id, walletId);
        result[outcome] += 1;
      } catch (error) {
        if (error instanceof ConcurrentWriteError) {
          result.skipped += 1; // a concurrent writer won; the next run will see the new state
          this.metrics.lockConflict("pending-reference");
          continue;
        }
        throw error;
      }
    }
    return result;
  }

  private retryOne(id: string, walletId: string): Promise<keyof Omit<PendingReferenceRunResult, "scanned">> {
    return this.uow.run(async (store) => {
      const now = this.clock.now();
      const wallet = await store.lockWallet(walletId);
      const tx = await store.lockTransactionSkipLocked(id);

      const stillDue =
        tx?.status === WagerTransactionStatus.PendingReference &&
        (!tx.nextReferenceAttemptAt || tx.nextReferenceAttemptAt <= now);
      if (!tx || !stillDue) return "skipped";

      const started = performance.now();
      await this.applier.apply({
        store,
        transaction: tx,
        wallet,
        isNew: false,
        now,
        ctx: { correlationId: tx.id, causationId: tx.id, occurredAt: now },
      });
      this.metrics.processingLatency("worker", (performance.now() - started) / 1000);

      const context = { transactionId: tx.id, walletId: tx.walletId, providerId: tx.providerId, attempt: tx.referenceAttempts };
      // `apply` mutated the status; widen TypeScript's narrowing from the check above.
      const status = tx.status as WagerTransactionStatus;
      switch (status) {
        case WagerTransactionStatus.PendingReference:
          this.metrics.retry("reference");
          this.logger.debug("reference still missing; rescheduled", context);
          return "rescheduled";
        case WagerTransactionStatus.Rejected:
          this.metrics.transactionOutcome(tx.status, "worker", tx.failureCode);
          this.logger.warn("pending reference rejected", { ...context, failureCode: tx.failureCode });
          return "rejected";
        default:
          this.metrics.transactionOutcome(tx.status, "worker");
          this.logger.info("pending reference resolved", { ...context, status: tx.status });
          return "resolved";
      }
    });
  }
}
