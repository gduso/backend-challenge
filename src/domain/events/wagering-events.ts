import type { MoneyProps } from "../shared/money";
import type { LedgerDirection } from "../wallet/ledger-direction";
import type { Wallet } from "../wallet/wallet";
import type { WalletLedgerEntry } from "../wallet/wallet-ledger-entry";
import type { FailureCode } from "../wagering/failure-code";
import {
  WagerTransactionStatus,
  type WagerTransaction,
  type WagerTransactionKind,
} from "../wagering/wager-transaction";
import { IntegrationEvent, type EventContext } from "./integration-event";

/** Fields shared by every transaction-level event. */
interface TransactionEventData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  status: WagerTransactionStatus;
}

function transactionData(tx: WagerTransaction): TransactionEventData {
  return {
    transactionId: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    status: tx.status,
  };
}

// ---------------------------------------------------------------------------

export interface WagerTransactionProcessedData extends TransactionEventData {
  referenceTransactionId?: string;
  resultingBalance: MoneyProps;
  processedAt: string;
}

/** Any applied transaction, including LOSS. */
export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = "WagerTransactionProcessed";
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionProcessed {
    return new WagerTransactionProcessed(
      IntegrationEvent.props(tx.id, ctx, {
        ...transactionData(tx),
        ...(tx.referenceTransactionId ? { referenceTransactionId: tx.referenceTransactionId } : {}),
        resultingBalance: tx.resultingBalance!.toJSON(),
        processedAt: tx.processedAt!.toISOString(),
      }),
    );
  }
}

// ---------------------------------------------------------------------------

export interface WagerTransactionRejectedData extends TransactionEventData {
  failureCode: FailureCode;
  rejectedAt: string;
}

/** Transaction rejected by a business rule (including exhausted reference lookups). */
export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = "WagerTransactionRejected";
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionRejected {
    return new WagerTransactionRejected(
      IntegrationEvent.props(tx.id, ctx, {
        ...transactionData(tx),
        failureCode: tx.failureCode!,
        rejectedAt: tx.processedAt!.toISOString(),
      }),
    );
  }
}

// ---------------------------------------------------------------------------

export interface WagerTransactionPendingReferenceData extends TransactionEventData {
  referenceExternalTransactionId: string;
  attempt: number;
  nextAttemptAt: string;
}

/** The referenced transaction has not arrived (or is not final) yet. */
export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = "WagerTransactionPendingReference";
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionPendingReference {
    return new WagerTransactionPendingReference(
      IntegrationEvent.props(tx.id, ctx, {
        ...transactionData(tx),
        referenceExternalTransactionId: tx.referenceExternalTransactionId!,
        attempt: tx.referenceAttempts,
        nextAttemptAt: tx.nextReferenceAttemptAt!.toISOString(),
      }),
    );
  }
}

// ---------------------------------------------------------------------------

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

/** Emitted only when the balance actually changes (one per ledger entry). */
export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = "WalletBalanceChanged";
  readonly version = 1;

  static from(wallet: Wallet, entry: WalletLedgerEntry, ctx: EventContext): WalletBalanceChanged {
    return new WalletBalanceChanged(
      IntegrationEvent.props(wallet.id, ctx, {
        walletId: wallet.id,
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        walletVersion: wallet.version,
      }),
    );
  }
}

// ---------------------------------------------------------------------------

/**
 * Integration events produced by a transaction's outcome. They are written to
 * the outbox in the same SQL transaction as the outcome itself.
 *
 *   PROCESSED          -> WagerTransactionProcessed (+ WalletBalanceChanged if an entry exists)
 *   REJECTED           -> WagerTransactionRejected
 *   PENDING_REFERENCE  -> WagerTransactionPendingReference
 */
export function eventsForOutcome(
  tx: WagerTransaction,
  wallet: Wallet | null,
  ledgerEntry: WalletLedgerEntry | undefined,
  ctx: EventContext,
): IntegrationEvent<unknown>[] {
  switch (tx.status) {
    case WagerTransactionStatus.Processed: {
      const events: IntegrationEvent<unknown>[] = [WagerTransactionProcessed.from(tx, ctx)];
      if (ledgerEntry && wallet) events.push(WalletBalanceChanged.from(wallet, ledgerEntry, ctx));
      return events;
    }
    case WagerTransactionStatus.Rejected:
      return [WagerTransactionRejected.from(tx, ctx)];
    case WagerTransactionStatus.PendingReference:
      return [WagerTransactionPendingReference.from(tx, ctx)];
    default:
      return [];
  }
}
