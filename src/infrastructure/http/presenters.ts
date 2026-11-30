import type { Wallet } from "@/domain/wallet/wallet";
import type { WalletLedgerEntry } from "@/domain/wallet/wallet-ledger-entry";
import type { WagerTransaction } from "@/domain/wagering/wager-transaction";

/** HTTP representations. Money is always { amount: "25.00", currency: "BRL" }. */

export const presentWallet = (w: Wallet) => ({
  id: w.id,
  playerId: w.playerId,
  balance: w.balance.toJSON(),
  version: w.version,
  createdAt: w.createdAt.toISOString(),
  updatedAt: w.updatedAt.toISOString(),
});

export const presentLedgerEntry = (e: WalletLedgerEntry) => e.toJSON();

export const presentTransaction = (t: WagerTransaction) => ({
  id: t.id,
  providerId: t.providerId,
  externalTransactionId: t.externalTransactionId,
  idempotencyKey: t.idempotencyKey,
  walletId: t.walletId,
  playerId: t.playerId,
  roundId: t.roundId,
  gameId: t.gameId,
  kind: t.kind,
  money: t.money.toJSON(),
  status: t.status,
  failureCode: t.failureCode ?? null,
  referenceExternalTransactionId: t.referenceExternalTransactionId ?? null,
  referenceTransactionId: t.referenceTransactionId ?? null,
  resultingBalance: t.resultingBalance?.toJSON() ?? null,
  referenceAttempts: t.referenceAttempts,
  nextReferenceAttemptAt: t.nextReferenceAttemptAt?.toISOString() ?? null,
  createdAt: t.createdAt.toISOString(),
  processedAt: t.processedAt?.toISOString() ?? null,
});
