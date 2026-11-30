import type { Wallet } from "@/domain/wallet/wallet";
import type { WalletLedgerEntry } from "@/domain/wallet/wallet-ledger-entry";
import type { WagerTransaction } from "@/domain/wagering/wager-transaction";
import type { InboxMessage } from "@/domain/messaging/inbox-message";
import type { OutboxMessage } from "@/domain/messaging/outbox-message";

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/**
 * Repositories bound to ONE open SQL transaction. Everything written through a
 * store commits or rolls back together — this is what makes transaction,
 * balance, ledger, inbox and outbox atomic.
 */
export interface WageringStore {
  // --- wallets
  /** SELECT … FOR UPDATE: blocks other writers of this wallet until commit. */
  lockWallet(walletId: string): Promise<Wallet | null>;
  findWallet(walletId: string): Promise<Wallet | null>;
  insertWallet(wallet: Wallet): void;
  saveWallet(wallet: Wallet): void;
  appendLedgerEntry(entry: WalletLedgerEntry, walletVersion: number): void;

  // --- transactions
  findTransactionById(id: string): Promise<WagerTransaction | null>;
  findTransactionByIdempotencyKey(key: string): Promise<WagerTransaction | null>;
  findTransactionByProviderExternal(providerId: string, externalId: string): Promise<WagerTransaction | null>;
  /** FOR UPDATE SKIP LOCKED: returns null when another worker holds the row. */
  lockTransactionSkipLocked(id: string): Promise<WagerTransaction | null>;
  insertTransaction(tx: WagerTransaction): void;
  saveTransaction(tx: WagerTransaction): void;
  /** True if a PROCESSED REFUND/ROLLBACK already references this transaction. */
  isReversed(referenceTransactionId: string): Promise<boolean>;
  /** Pulls forward the next retry of PENDING_REFERENCE transactions waiting on this one. */
  wakeDependents(providerId: string, externalTransactionId: string, now: Date): Promise<number>;

  // --- inbox / outbox
  /** INSERT … ON CONFLICT DO NOTHING. Returns the existing row on a duplicate. */
  recordInbox(message: InboxMessage): Promise<{ duplicate: false } | { duplicate: true; existing: InboxMessage }>;
  enqueueOutbox(messages: OutboxMessage[]): void;
  /**
   * Claims due, unpublished outbox messages with FOR UPDATE SKIP LOCKED:
   * concurrent publishers each get a disjoint batch and never wait on each other.
   */
  claimDueOutbox(now: Date, limit: number): Promise<OutboxMessage[]>;
  saveOutbox(message: OutboxMessage): void;

  // --- workers
  /** PENDING_REFERENCE transactions whose next attempt is due (no lock taken). */
  findDuePendingReferences(now: Date, limit: number): Promise<{ id: string; walletId: string }[]>;
}

/** Publishes an outbox message to the broker. Must be safe to call more than once. */
export interface EventPublisher {
  publish(message: OutboxMessage): Promise<void>;
}

export interface UnitOfWork {
  /** Runs `work` inside a single SQL transaction; commits on success, rolls back on throw. */
  run<T>(work: (store: WageringStore) => Promise<T>): Promise<T>;
}
