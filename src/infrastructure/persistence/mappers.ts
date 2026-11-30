import { Money } from "@/domain/shared/money";
import { Wallet } from "@/domain/wallet/wallet";
import { WalletLedgerEntry } from "@/domain/wallet/wallet-ledger-entry";
import type { LedgerDirection } from "@/domain/wallet/ledger-direction";
import {
  WagerTransaction,
  type WagerTransactionKind,
  type WagerTransactionStatus,
} from "@/domain/wagering/wager-transaction";
import type { FailureCode } from "@/domain/wagering/failure-code";
import { OutboxMessage } from "@/domain/messaging/outbox-message";
import {
  LedgerEntryRecord,
  OutboxRecord,
  WagerTransactionRecord,
  WalletRecord,
} from "./entities";

/** Persisted amounts are exact numeric strings; they may be negative only in theory. */
const money = (amount: string, currency: string) => Money.fromSigned({ amount, currency });

// --- Wallet

export function walletToDomain(r: WalletRecord): Wallet {
  return Wallet.rehydrate({
    id: r.id,
    playerId: r.playerId,
    currency: r.currency,
    balance: money(r.balance, r.currency),
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  });
}

export function walletToRecord(w: Wallet, target: WalletRecord = new WalletRecord()): WalletRecord {
  target.id = w.id;
  target.playerId = w.playerId;
  target.currency = w.currency;
  target.balance = w.balance.amount;
  target.version = w.version;
  target.createdAt = w.createdAt;
  target.updatedAt = w.updatedAt;
  return target;
}

// --- WagerTransaction

export function transactionToDomain(r: WagerTransactionRecord): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: r.id,
    providerId: r.providerId,
    externalTransactionId: r.externalTransactionId,
    idempotencyKey: r.idempotencyKey,
    payloadHash: r.payloadHash,
    walletId: r.walletId,
    playerId: r.playerId,
    roundId: r.roundId,
    gameId: r.gameId,
    kind: r.kind as WagerTransactionKind,
    money: money(r.amount, r.currency),
    referenceExternalTransactionId: r.referenceExternalTransactionId ?? undefined,
    createdAt: r.createdAt,
    status: r.status as WagerTransactionStatus,
    referenceTransactionId: r.referenceTransactionId ?? undefined,
    failureCode: (r.failureCode as FailureCode | null) ?? undefined,
    processedAt: r.processedAt ?? undefined,
    resultingBalance: r.resultingBalance !== null ? money(r.resultingBalance, r.currency) : undefined,
    referenceAttempts: r.referenceAttempts,
    nextReferenceAttemptAt: r.nextReferenceAttemptAt ?? undefined,
  });
}

export function transactionToRecord(
  t: WagerTransaction,
  updatedAt: Date,
  target: WagerTransactionRecord = new WagerTransactionRecord(),
): WagerTransactionRecord {
  target.id = t.id;
  target.providerId = t.providerId;
  target.externalTransactionId = t.externalTransactionId;
  target.idempotencyKey = t.idempotencyKey;
  target.payloadHash = t.payloadHash;
  target.walletId = t.walletId;
  target.playerId = t.playerId;
  target.roundId = t.roundId;
  target.gameId = t.gameId;
  target.kind = t.kind;
  target.amount = t.money.amount;
  target.currency = t.money.currency;
  target.referenceExternalTransactionId = t.referenceExternalTransactionId ?? null;
  target.referenceTransactionId = t.referenceTransactionId ?? null;
  target.status = t.status;
  target.failureCode = t.failureCode ?? null;
  target.resultingBalance = t.resultingBalance?.amount ?? null;
  target.referenceAttempts = t.referenceAttempts;
  target.nextReferenceAttemptAt = t.nextReferenceAttemptAt ?? null;
  target.processedAt = t.processedAt ?? null;
  target.createdAt = t.createdAt;
  target.updatedAt = updatedAt;
  return target;
}

// --- Ledger

export function ledgerEntryToDomain(r: LedgerEntryRecord): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    id: r.id,
    walletId: r.wallet.id,
    transactionId: r.transaction.id,
    direction: r.direction as LedgerDirection,
    money: money(r.amount, r.currency),
    balanceBefore: money(r.balanceBefore, r.currency),
    balanceAfter: money(r.balanceAfter, r.currency),
    createdAt: r.createdAt,
  });
}

// --- Outbox

export function outboxToDomain(r: OutboxRecord): OutboxMessage {
  return OutboxMessage.rehydrate({
    id: r.id,
    aggregateId: r.aggregateId,
    eventType: r.eventType,
    payload: r.payload,
    occurredAt: r.occurredAt,
    attempts: r.attempts,
    nextAttemptAt: r.nextAttemptAt ?? undefined,
    publishedAt: r.publishedAt ?? undefined,
    lastError: r.lastError ?? undefined,
  });
}

export function outboxToRecord(m: OutboxMessage, target: OutboxRecord = new OutboxRecord()): OutboxRecord {
  target.id = m.id;
  target.aggregateId = m.aggregateId;
  target.eventType = m.eventType;
  target.payload = { ...m.payload };
  target.occurredAt = m.occurredAt;
  target.attempts = m.attempts;
  target.nextAttemptAt = m.nextAttemptAt ?? null;
  target.publishedAt = m.publishedAt ?? null;
  target.lastError = m.lastError ?? null;
  return target;
}
