import { EntitySchema } from "@mikro-orm/core";

/*
 * Persistence records — plain data shaped like the tables. The domain model
 * never sees these classes: mappers translate records <-> aggregates, so the
 * domain has no ORM types or decorators. Money columns are numeric(20,2) and
 * are read as strings (DecimalType "string" mode), never as JS numbers.
 *
 * The schema itself is owned by the hand-written migrations; these mappings
 * only describe it to the Unit of Work.
 */

export class WalletRecord {
  id!: string;
  playerId!: string;
  currency!: string;
  balance!: string;
  version!: number;
  createdAt!: Date;
  updatedAt!: Date;
}

export class WagerTransactionRecord {
  id!: string;
  providerId!: string;
  externalTransactionId!: string;
  idempotencyKey!: string;
  payloadHash!: string;
  walletId!: string;
  playerId!: string;
  roundId!: string;
  gameId!: string;
  kind!: string;
  amount!: string;
  currency!: string;
  referenceExternalTransactionId!: string | null;
  referenceTransactionId!: string | null;
  status!: string;
  failureCode!: string | null;
  resultingBalance!: string | null;
  referenceAttempts!: number;
  nextReferenceAttemptAt!: Date | null;
  processedAt!: Date | null;
  createdAt!: Date;
  updatedAt!: Date;
}

export class LedgerEntryRecord {
  id!: string;
  /** Relations (not plain ids) so the Unit of Work inserts parents first. */
  wallet!: WalletRecord;
  transaction!: WagerTransactionRecord;
  currency!: string;
  direction!: string;
  amount!: string;
  balanceBefore!: string;
  balanceAfter!: string;
  walletVersion!: number;
  createdAt!: Date;
}

export class InboxRecord {
  consumerName!: string;
  messageId!: string;
  payloadHash!: string;
  receivedAt!: Date;
  processedAt!: Date | null;
}

export class OutboxRecord {
  id!: string;
  aggregateId!: string;
  eventType!: string;
  payload!: Record<string, unknown>;
  occurredAt!: Date;
  attempts!: number;
  nextAttemptAt!: Date | null;
  publishedAt!: Date | null;
  lastError!: string | null;
}

const money = { type: "decimal", columnType: "numeric(20,2)" } as const;
const timestamp = { type: "Date", columnType: "timestamptz" } as const;

export const WalletSchema = new EntitySchema<WalletRecord>({
  class: WalletRecord,
  tableName: "wallets",
  properties: {
    id: { type: "uuid", primary: true },
    playerId: { type: "uuid" },
    currency: { type: "string", length: 3 },
    balance: { ...money },
    version: { type: "integer" },
    createdAt: { ...timestamp },
    updatedAt: { ...timestamp },
  },
});

export const WagerTransactionSchema = new EntitySchema<WagerTransactionRecord>({
  class: WagerTransactionRecord,
  tableName: "wager_transactions",
  properties: {
    id: { type: "uuid", primary: true },
    providerId: { type: "string" },
    externalTransactionId: { type: "string" },
    idempotencyKey: { type: "string" },
    payloadHash: { type: "string" },
    walletId: { type: "uuid" },
    playerId: { type: "uuid" },
    roundId: { type: "string" },
    gameId: { type: "string" },
    kind: { type: "string" },
    amount: { ...money },
    currency: { type: "string", length: 3 },
    referenceExternalTransactionId: { type: "string", nullable: true },
    referenceTransactionId: { type: "uuid", nullable: true },
    status: { type: "string" },
    failureCode: { type: "string", nullable: true },
    resultingBalance: { ...money, nullable: true },
    referenceAttempts: { type: "integer" },
    nextReferenceAttemptAt: { ...timestamp, nullable: true },
    processedAt: { ...timestamp, nullable: true },
    createdAt: { ...timestamp },
    updatedAt: { ...timestamp },
  },
});

export const LedgerEntrySchema = new EntitySchema<LedgerEntryRecord>({
  class: LedgerEntryRecord,
  tableName: "wallet_ledger_entries",
  properties: {
    id: { type: "uuid", primary: true },
    wallet: { kind: "m:1", entity: () => WalletRecord, fieldName: "wallet_id" },
    transaction: { kind: "m:1", entity: () => WagerTransactionRecord, fieldName: "transaction_id" },
    currency: { type: "string", length: 3 },
    direction: { type: "string" },
    amount: { ...money },
    balanceBefore: { ...money },
    balanceAfter: { ...money },
    walletVersion: { type: "integer" },
    createdAt: { ...timestamp },
  },
});

export const InboxSchema = new EntitySchema<InboxRecord>({
  class: InboxRecord,
  tableName: "inbox_messages",
  properties: {
    consumerName: { type: "string", primary: true },
    messageId: { type: "string", primary: true },
    payloadHash: { type: "string" },
    receivedAt: { ...timestamp },
    processedAt: { ...timestamp, nullable: true },
  },
});

export const OutboxSchema = new EntitySchema<OutboxRecord>({
  class: OutboxRecord,
  tableName: "outbox_messages",
  properties: {
    id: { type: "uuid", primary: true },
    aggregateId: { type: "string" },
    eventType: { type: "string" },
    payload: { type: "json", columnType: "jsonb" },
    occurredAt: { ...timestamp },
    attempts: { type: "integer" },
    nextAttemptAt: { ...timestamp, nullable: true },
    publishedAt: { ...timestamp, nullable: true },
    lastError: { type: "string", nullable: true },
  },
});

export const ENTITIES = [WalletSchema, WagerTransactionSchema, LedgerEntrySchema, InboxSchema, OutboxSchema];
