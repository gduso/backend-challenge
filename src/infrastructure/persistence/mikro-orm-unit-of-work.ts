import {
  ConnectionException,
  DeadlockException,
  LockMode,
  LockWaitTimeoutException,
  UniqueConstraintViolationException,
} from "@mikro-orm/core";
import type { EntityManager, MikroORM } from "@mikro-orm/postgresql";
import type { Wallet } from "@/domain/wallet/wallet";
import type { WalletLedgerEntry } from "@/domain/wallet/wallet-ledger-entry";
import {
  WagerTransactionKind,
  WagerTransactionStatus,
  type WagerTransaction,
} from "@/domain/wagering/wager-transaction";
import { InboxMessage } from "@/domain/messaging/inbox-message";
import type { OutboxMessage } from "@/domain/messaging/outbox-message";
import { ConcurrentWriteError, TransientInfrastructureError } from "@/application/errors";
import type { UnitOfWork, WageringStore } from "@/application/ports";
import {
  InboxRecord,
  LedgerEntryRecord,
  OutboxRecord,
  WagerTransactionRecord,
  WalletRecord,
} from "./entities";
import {
  outboxToDomain,
  outboxToRecord,
  transactionToDomain,
  transactionToRecord,
  walletToDomain,
  walletToRecord,
} from "./mappers";

/**
 * UnitOfWork over MikroORM: each `run` forks a fresh EntityManager (own
 * Identity Map) and wraps the work in `em.transactional()`. Writes are staged
 * with `persist` and flushed in one go at COMMIT; the Unit of Work orders the
 * inserts by relation (wallet -> transaction -> ledger entry).
 */
export class MikroOrmUnitOfWork implements UnitOfWork {
  constructor(private readonly orm: MikroORM) {}

  async run<T>(work: (store: WageringStore) => Promise<T>): Promise<T> {
    try {
      return await this.orm.em.fork().transactional((em) => work(new MikroOrmWageringStore(em)));
    } catch (error) {
      throw translateDriverError(error);
    }
  }
}

const TRANSIENT_SQLSTATES = new Set([
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "55P03", // lock_not_available
  "57P01", // admin_shutdown
  "57P03", // cannot_connect_now
  "53300", // too_many_connections
  "08000", // connection_exception
  "08003", // connection_does_not_exist
  "08006", // connection_failure
]);
const TRANSIENT_NODE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND"]);

/** Maps driver failures to application errors; anything else is re-thrown as-is (a bug → 500). */
export function translateDriverError(error: unknown): unknown {
  if (error instanceof UniqueConstraintViolationException) {
    return new ConcurrentWriteError(constraintName(error));
  }
  if (
    error instanceof ConnectionException ||
    error instanceof DeadlockException ||
    error instanceof LockWaitTimeoutException
  ) {
    return new TransientInfrastructureError("Database temporarily unavailable", error);
  }
  const code = (error as { code?: string; sqlState?: string })?.sqlState ?? (error as { code?: string })?.code;
  if (code && (TRANSIENT_SQLSTATES.has(code) || TRANSIENT_NODE_CODES.has(code))) {
    return new TransientInfrastructureError("Database temporarily unavailable", error);
  }
  return error;
}

function constraintName(error: UniqueConstraintViolationException): string | undefined {
  const fromDriver = (error as unknown as { constraint?: string }).constraint;
  if (fromDriver) return fromDriver;
  return /constraint "([^"]+)"/.exec(error.message)?.[1];
}

class MikroOrmWageringStore implements WageringStore {
  /** Managed records loaded/created in this transaction, keyed by id. */
  private readonly walletRecords = new Map<string, WalletRecord>();
  private readonly transactionRecords = new Map<string, WagerTransactionRecord>();
  private readonly outboxRecords = new Map<string, OutboxRecord>();

  constructor(private readonly em: EntityManager) {}

  // --- wallets

  async lockWallet(walletId: string): Promise<Wallet | null> {
    const record = await this.em.findOne(
      WalletRecord,
      { id: walletId },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    );
    return record ? this.trackWallet(record) : null;
  }

  async findWallet(walletId: string): Promise<Wallet | null> {
    const record = await this.em.findOne(WalletRecord, { id: walletId });
    return record ? this.trackWallet(record) : null;
  }

  insertWallet(wallet: Wallet): void {
    const record = walletToRecord(wallet);
    this.em.persist(record);
    this.walletRecords.set(wallet.id, record);
  }

  saveWallet(wallet: Wallet): void {
    const record = this.walletRecords.get(wallet.id);
    if (!record) throw new Error(`Wallet ${wallet.id} was not loaded in this unit of work`);
    walletToRecord(wallet, record);
  }

  appendLedgerEntry(entry: WalletLedgerEntry, walletVersion: number): void {
    const record = new LedgerEntryRecord();
    record.id = entry.id;
    record.wallet = this.walletRecords.get(entry.walletId) ?? this.em.getReference(WalletRecord, entry.walletId);
    record.transaction =
      this.transactionRecords.get(entry.transactionId) ??
      this.em.getReference(WagerTransactionRecord, entry.transactionId);
    record.currency = entry.money.currency;
    record.direction = entry.direction;
    record.amount = entry.money.amount;
    record.balanceBefore = entry.balanceBefore.amount;
    record.balanceAfter = entry.balanceAfter.amount;
    record.walletVersion = walletVersion;
    record.createdAt = entry.createdAt;
    this.em.persist(record);
  }

  // --- transactions

  async findTransactionById(id: string): Promise<WagerTransaction | null> {
    return this.trackTransaction(await this.em.findOne(WagerTransactionRecord, { id }));
  }

  async findTransactionByIdempotencyKey(key: string): Promise<WagerTransaction | null> {
    return this.trackTransaction(await this.em.findOne(WagerTransactionRecord, { idempotencyKey: key }));
  }

  async findTransactionByProviderExternal(providerId: string, externalId: string): Promise<WagerTransaction | null> {
    return this.trackTransaction(
      await this.em.findOne(WagerTransactionRecord, { providerId, externalTransactionId: externalId }),
    );
  }

  async lockTransactionSkipLocked(id: string): Promise<WagerTransaction | null> {
    return this.trackTransaction(
      await this.em.findOne(
        WagerTransactionRecord,
        { id },
        { lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE, refresh: true },
      ),
    );
  }

  insertTransaction(tx: WagerTransaction): void {
    const record = transactionToRecord(tx, tx.createdAt);
    this.em.persist(record);
    this.transactionRecords.set(tx.id, record);
  }

  saveTransaction(tx: WagerTransaction): void {
    const record = this.transactionRecords.get(tx.id);
    if (!record) throw new Error(`Transaction ${tx.id} was not loaded in this unit of work`);
    transactionToRecord(tx, new Date(), record);
  }

  async isReversed(referenceTransactionId: string): Promise<boolean> {
    const count = await this.em.count(WagerTransactionRecord, {
      referenceTransactionId,
      kind: { $in: [WagerTransactionKind.Refund, WagerTransactionKind.Rollback] },
      status: WagerTransactionStatus.Processed,
    });
    return count > 0;
  }

  async wakeDependents(providerId: string, externalTransactionId: string, now: Date): Promise<number> {
    return this.em.nativeUpdate(
      WagerTransactionRecord,
      {
        status: WagerTransactionStatus.PendingReference,
        providerId,
        referenceExternalTransactionId: externalTransactionId,
        nextReferenceAttemptAt: { $gt: now },
      },
      { nextReferenceAttemptAt: now, updatedAt: now },
    );
  }

  // --- inbox / outbox

  async recordInbox(
    message: InboxMessage,
  ): Promise<{ duplicate: false } | { duplicate: true; existing: InboxMessage }> {
    const inserted = await this.em.execute<{ message_id: string }[]>(
      `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
       values (?, ?, ?, ?, ?)
       on conflict (consumer_name, message_id) do nothing
       returning message_id`,
      [message.consumerName, message.messageId, message.payloadHash, message.receivedAt, message.processedAt ?? null],
    );
    if (inserted.length > 0) return { duplicate: false };

    const existing = await this.em.findOneOrFail(InboxRecord, {
      consumerName: message.consumerName,
      messageId: message.messageId,
    });
    return {
      duplicate: true,
      existing: InboxMessage.rehydrate({
        messageId: existing.messageId,
        consumerName: existing.consumerName,
        payloadHash: existing.payloadHash,
        receivedAt: existing.receivedAt,
        processedAt: existing.processedAt ?? undefined,
      }),
    };
  }

  enqueueOutbox(messages: OutboxMessage[]): void {
    for (const message of messages) this.em.persist(outboxToRecord(message));
  }

  async claimDueOutbox(now: Date, limit: number): Promise<OutboxMessage[]> {
    const records = await this.em.find(
      OutboxRecord,
      { publishedAt: null, $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
      { orderBy: { occurredAt: "asc", id: "asc" }, limit, lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE },
    );
    for (const record of records) this.outboxRecords.set(record.id, record);
    return records.map(outboxToDomain);
  }

  saveOutbox(message: OutboxMessage): void {
    const record = this.outboxRecords.get(message.id);
    if (!record) throw new Error(`Outbox message ${message.id} was not claimed in this unit of work`);
    outboxToRecord(message, record);
  }

  // --- workers

  async findDuePendingReferences(now: Date, limit: number): Promise<{ id: string; walletId: string }[]> {
    const records = await this.em.find(
      WagerTransactionRecord,
      { status: WagerTransactionStatus.PendingReference, nextReferenceAttemptAt: { $lte: now } },
      { fields: ["id", "walletId"], orderBy: { nextReferenceAttemptAt: "asc" }, limit, disableIdentityMap: true },
    );
    return records.map((r) => ({ id: r.id, walletId: r.walletId }));
  }

  // --- helpers

  private trackWallet(record: WalletRecord): Wallet {
    this.walletRecords.set(record.id, record);
    return walletToDomain(record);
  }

  private trackTransaction(record: WagerTransactionRecord | null): WagerTransaction | null {
    if (!record) return null;
    this.transactionRecords.set(record.id, record);
    return transactionToDomain(record);
  }
}
