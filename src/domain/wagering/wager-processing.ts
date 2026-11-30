import { nextAttemptAt, type BackoffPolicy } from "../shared/backoff";
import type { Wallet } from "../wallet/wallet";
import type { WalletLedgerEntry } from "../wallet/wallet-ledger-entry";
import { InsufficientFundsError } from "../wallet/wallet-errors";
import { FailureCode } from "./failure-code";
import type { WagerTransaction } from "./wager-transaction";
import { InvalidTransactionStateError } from "./wager-transaction-errors";

export interface ReferenceRetryPolicy extends BackoffPolicy {
  /** Attempts to resolve a missing reference before rejecting. */
  maxAttempts: number;
}

export interface ProcessWagerInput {
  transaction: WagerTransaction;
  /** null when the walletId does not exist. Must be locked by the caller. */
  wallet: Wallet | null;
  /**
   * The referenced transaction, resolved by (providerId, referenceExternalTransactionId).
   * null when it has not arrived (yet); ignored when the transaction has no reference.
   */
  reference: WagerTransaction | null;
  /** True when the reference was already reversed by another transaction. */
  referenceAlreadyReversed: boolean;
  now: Date;
  retryPolicy: ReferenceRetryPolicy;
}

export interface ProcessWagerResult {
  /** Present only when the balance changed. */
  ledgerEntry?: WalletLedgerEntry;
}

/**
 * Decides and applies the outcome of a non-terminal transaction.
 *
 * Pure domain logic: mutates the given `transaction` and `wallet` in memory
 * and returns the ledger entry to persist. Persistence, locking and events
 * are the application layer's job. Order of checks:
 *   wallet exists -> wallet owner -> currency -> reference -> balance.
 */
export function processWager(input: ProcessWagerInput): ProcessWagerResult {
  const { transaction: tx, wallet, reference, now } = input;

  if (tx.isTerminal()) {
    throw new InvalidTransactionStateError(tx.id, tx.status, "process");
  }

  if (!wallet) return reject(tx, FailureCode.WalletNotFound, now);
  if (wallet.id !== tx.walletId) {
    throw new Error(`processWager received wallet ${wallet.id} for transaction on ${tx.walletId}`);
  }
  if (wallet.playerId !== tx.playerId) return reject(tx, FailureCode.WalletPlayerMismatch, now);
  if (wallet.currency !== tx.money.currency) {
    return reject(tx, FailureCode.CurrencyMismatch, now, wallet);
  }

  if (tx.hasReference()) {
    if (!reference) {
      return waitForReference(input, FailureCode.ReferenceNotFound, wallet);
    }
    const check = tx.checkReference(reference);
    if (check.outcome === "reject") return reject(tx, check.code, now, wallet);
    if (check.outcome === "wait") {
      return waitForReference(input, FailureCode.ReferenceNotProcessed, wallet);
    }
    if (tx.isReversal() && input.referenceAlreadyReversed) {
      return reject(tx, FailureCode.ReferenceAlreadyReversed, now, wallet);
    }
  }

  const referenceId = reference?.id;

  if (!tx.affectsBalance()) {
    tx.markProcessed(referenceId, now, wallet.balance);
    return {};
  }

  try {
    const direction = tx.ledgerDirectionFor(reference ?? undefined);
    const ledgerEntry = wallet.move(direction, tx.money, tx.id, now);
    tx.markProcessed(referenceId, now, wallet.balance);
    return { ledgerEntry };
  } catch (error) {
    if (error instanceof InsufficientFundsError) {
      return reject(tx, tx.insufficientFundsCode(), now, wallet);
    }
    throw error;
  }
}

function reject(tx: WagerTransaction, code: FailureCode, now: Date, wallet?: Wallet): ProcessWagerResult {
  tx.reject(code, now, wallet?.balance);
  return {};
}

/** Schedules another reference lookup, or rejects once the retry budget is spent. */
function waitForReference(
  input: ProcessWagerInput,
  exhaustedCode: FailureCode,
  wallet: Wallet,
): ProcessWagerResult {
  const { transaction: tx, now, retryPolicy } = input;
  if (tx.referenceAttempts >= retryPolicy.maxAttempts) {
    return reject(tx, exhaustedCode, now, wallet);
  }
  tx.markPendingReference(nextAttemptAt(now, tx.referenceAttempts + 1, retryPolicy));
  return {};
}
