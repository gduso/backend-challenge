import type { Wallet } from "@/domain/wallet/wallet";
import {
  WagerTransactionStatus,
  type WagerTransaction,
} from "@/domain/wagering/wager-transaction";
import { processWager, type ReferenceRetryPolicy } from "@/domain/wagering/wager-processing";
import { eventsForOutcome } from "@/domain/events/wagering-events";
import type { EventContext } from "@/domain/events/integration-event";
import { OutboxMessage } from "@/domain/messaging/outbox-message";
import type { WageringStore } from "../ports";

/**
 * Applies a non-terminal transaction against an already LOCKED wallet and
 * stages every resulting write in the same store (same SQL transaction):
 * transaction row, ledger entry, wallet balance, outbox events and the
 * wake-up of dependents waiting on this transaction.
 *
 * Shared by the submission use case and the PENDING_REFERENCE worker.
 */
export class WagerApplier {
  constructor(private readonly retryPolicy: ReferenceRetryPolicy) {}

  async apply(params: {
    store: WageringStore;
    transaction: WagerTransaction;
    wallet: Wallet | null;
    isNew: boolean;
    now: Date;
    ctx: EventContext;
  }): Promise<void> {
    const { store, transaction: tx, wallet, isNew, now, ctx } = params;

    let reference: WagerTransaction | null = null;
    let referenceAlreadyReversed = false;
    if (tx.referenceExternalTransactionId) {
      reference = await store.findTransactionByProviderExternal(tx.providerId, tx.referenceExternalTransactionId);
      if (reference && tx.isReversal()) {
        referenceAlreadyReversed = await store.isReversed(reference.id);
      }
    }

    const wasPendingReference = tx.status === WagerTransactionStatus.PendingReference;
    const { ledgerEntry } = processWager({
      transaction: tx,
      wallet,
      reference,
      referenceAlreadyReversed,
      now,
      retryPolicy: this.retryPolicy,
    });

    if (isNew) store.insertTransaction(tx);
    else store.saveTransaction(tx);

    if (ledgerEntry && wallet) {
      store.appendLedgerEntry(ledgerEntry, wallet.version);
      store.saveWallet(wallet);
    }

    // Announce "waiting for reference" once, not on every retry.
    const stillWaiting = wasPendingReference && tx.status === WagerTransactionStatus.PendingReference;
    const events = stillWaiting ? [] : eventsForOutcome(tx, wallet, ledgerEntry, ctx);
    store.enqueueOutbox(events.map((event) => OutboxMessage.enqueue(event)));

    if (tx.status === WagerTransactionStatus.Processed) {
      await store.wakeDependents(tx.providerId, tx.externalTransactionId, now);
    }
  }
}
