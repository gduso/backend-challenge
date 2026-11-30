import type { MoneyProps } from "@/domain/shared/money";
import type { FailureCode } from "@/domain/wagering/failure-code";
import { WagerTransaction, type WagerTransactionStatus } from "@/domain/wagering/wager-transaction";
import { InboxMessage } from "@/domain/messaging/inbox-message";
import { ConcurrentWriteError, IdempotencyConflictError, InboxPayloadConflictError } from "../errors";
import type { Clock, UnitOfWork, WageringStore } from "../ports";
import { noopMetrics, type Metrics } from "../observability";
import { wagerPayloadHash } from "../payload-hash";
import type { SubmitWagerCommand } from "./submit-command";
import type { WagerApplier } from "./wager-applier";

export interface SubmissionContext {
  correlationId: string;
  /** Present when the command came from a queue: enables inbox deduplication. */
  inbox?: { consumerName: string; messageId: string; payloadHash: string };
}

export interface SubmitWagerResult {
  transactionId: string;
  status: WagerTransactionStatus;
  /** Balance observed when the transaction reached its outcome (absent while pending / wallet unknown). */
  balance?: MoneyProps;
  failureCode?: FailureCode;
  idempotentReplay: boolean;
  /** True when the SQS message itself was a redelivery caught by the inbox. */
  duplicateMessage: boolean;
}

/**
 * Single entry point for provider operations, used by BOTH the HTTP
 * controller and the SQS consumer.
 *
 * Inside one SQL transaction:
 *   1. record the inbox row (queue only) — a redelivery stops here
 *   2. lock the wallet (SELECT … FOR UPDATE) — serialises writers per wallet
 *   3. look up the idempotency key — same payload = replay, different = conflict
 *   4. create + apply the transaction, ledger, balance and outbox events
 */
export class SubmitWagerTransaction {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly applier: WagerApplier,
    private readonly clock: Clock,
    private readonly metrics: Metrics = noopMetrics,
  ) {}

  async execute(command: SubmitWagerCommand, ctx: SubmissionContext): Promise<SubmitWagerResult> {
    const payloadHash = wagerPayloadHash(
      { ...command, kind: command.kind, money: command.rawMoney },
      command.money.amount,
    );

    try {
      return await this.uow.run((store) => this.submit(store, command, payloadHash, ctx));
    } catch (error) {
      // A concurrent writer committed the same key/message first (only possible
      // when there was no wallet row to lock). Retry once: we will now see it.
      if (error instanceof ConcurrentWriteError) {
        this.metrics.lockConflict(error.constraint ?? "unique_violation");
        return this.uow.run((store) => this.submit(store, command, payloadHash, ctx));
      }
      throw error;
    }
  }

  private async submit(
    store: WageringStore,
    command: SubmitWagerCommand,
    payloadHash: string,
    ctx: SubmissionContext,
  ): Promise<SubmitWagerResult> {
    const now = this.clock.now();

    if (ctx.inbox) {
      const inbox = InboxMessage.receive({ ...ctx.inbox, receivedAt: now });
      inbox.markProcessed(now); // committed together with the effects below
      const recorded = await store.recordInbox(inbox);
      if (recorded.duplicate) {
        if (!recorded.existing.matchesPayload(ctx.inbox.payloadHash)) {
          throw new InboxPayloadConflictError(ctx.inbox.messageId);
        }
        const original = await store.findTransactionByIdempotencyKey(command.idempotencyKey);
        if (original) return toResult(original, { idempotentReplay: true, duplicateMessage: true });
        // The original message was consumed but did not create this key
        // (e.g. it carried a different key); fall through and treat as new.
      }
    }

    const wallet = await store.lockWallet(command.walletId);

    const existing = await store.findTransactionByIdempotencyKey(command.idempotencyKey);
    if (existing) {
      if (!existing.matchesPayload(payloadHash)) {
        throw new IdempotencyConflictError(command.idempotencyKey, existing.id, "payload differs from the original");
      }
      return toResult(existing, { idempotentReplay: true, duplicateMessage: false });
    }

    const sameExternal = await store.findTransactionByProviderExternal(
      command.providerId,
      command.externalTransactionId,
    );
    if (sameExternal) {
      throw new IdempotencyConflictError(
        command.idempotencyKey,
        sameExternal.id,
        `externalTransactionId already used with key "${sameExternal.idempotencyKey}"`,
      );
    }

    const transaction = WagerTransaction.create({
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      idempotencyKey: command.idempotencyKey,
      payloadHash,
      walletId: command.walletId,
      playerId: command.playerId,
      roundId: command.roundId,
      gameId: command.gameId,
      kind: command.kind,
      money: command.money,
      referenceExternalTransactionId: command.referenceExternalTransactionId,
      createdAt: now,
    });

    await this.applier.apply({
      store,
      transaction,
      wallet,
      isNew: true,
      now,
      ctx: { correlationId: ctx.correlationId, causationId: ctx.inbox?.messageId, occurredAt: now },
    });

    return toResult(transaction, { idempotentReplay: false, duplicateMessage: false });
  }
}

export function toResult(
  tx: WagerTransaction,
  flags: { idempotentReplay: boolean; duplicateMessage: boolean },
): SubmitWagerResult {
  return {
    transactionId: tx.id,
    status: tx.status,
    ...(tx.resultingBalance ? { balance: tx.resultingBalance.toJSON() } : {}),
    ...(tx.failureCode ? { failureCode: tx.failureCode } : {}),
    ...flags,
  };
}
