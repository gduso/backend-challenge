import type { Money } from "@/domain/shared/money";
import type { Wallet } from "@/domain/wallet/wallet";
import type { WalletLedgerEntry } from "@/domain/wallet/wallet-ledger-entry";
import type { WagerTransaction } from "@/domain/wagering/wager-transaction";
import { NotFoundError, ValidationError } from "./errors";

/** Read-side port: plain reads, no locks, no writes. */
export interface WageringReadModel {
  findWallet(walletId: string): Promise<Wallet | null>;
  /** Entries ordered by id (UUIDv7, i.e. time order), strictly after `afterId`. */
  ledgerPage(walletId: string, afterId: string | undefined, limit: number): Promise<WalletLedgerEntry[]>;
  findTransaction(id: string): Promise<WagerTransaction | null>;
  findTransactionByProviderExternal(providerId: string, externalId: string): Promise<WagerTransaction | null>;
  /**
   * Stored balance and the balance rebuilt from the ledger, read in ONE
   * statement so both come from the same snapshot.
   */
  balanceSnapshot(walletId: string): Promise<{ stored: Money; calculated: Money; entries: number } | null>;
  /** Age in seconds of the oldest unpublished outbox message (0 when none). */
  outboxLagSeconds(): Promise<number>;
  /** Cheap connectivity check for readiness. */
  ping(): Promise<void>;
}

export interface LedgerPage {
  items: WalletLedgerEntry[];
  nextCursor: string | null;
}

const MAX_LIMIT = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Opaque, stable cursor: base64url of the last returned entry id. Entries are
 * immutable and ids are time-ordered, so pages never shift or repeat when new
 * entries are appended.
 */
export const LedgerCursor = {
  encode: (entryId: string) => Buffer.from(`v1:${entryId}`).toString("base64url"),
  decode(cursor: string): string {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const id = decoded.startsWith("v1:") ? decoded.slice(3) : "";
    if (!UUID.test(id)) throw new ValidationError("Invalid cursor");
    return id;
  },
};

export class WageringQueries {
  constructor(private readonly read: WageringReadModel) {}

  async wallet(walletId: string): Promise<Wallet> {
    assertUuid(walletId, "walletId");
    const wallet = await this.read.findWallet(walletId);
    if (!wallet) throw new NotFoundError("Wallet", walletId);
    return wallet;
  }

  async ledger(walletId: string, cursor: string | undefined, limitParam: string | undefined): Promise<LedgerPage> {
    await this.wallet(walletId);
    const limit = limitParam === undefined ? 50 : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new ValidationError(`limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
    const afterId = cursor ? LedgerCursor.decode(cursor) : undefined;

    // Fetch one extra row to know whether another page exists.
    const rows = await this.read.ledgerPage(walletId, afterId, limit + 1);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? LedgerCursor.encode(last.id) : null };
  }

  async transaction(id: string): Promise<WagerTransaction> {
    assertUuid(id, "transactionId");
    const tx = await this.read.findTransaction(id);
    if (!tx) throw new NotFoundError("Transaction", id);
    return tx;
  }

  async transactionByProvider(providerId: string, externalId: string): Promise<WagerTransaction> {
    const tx = await this.read.findTransactionByProviderExternal(providerId, externalId);
    if (!tx) throw new NotFoundError("Transaction", `${providerId}/${externalId}`);
    return tx;
  }
}

function assertUuid(value: string, field: string): void {
  if (!UUID.test(value)) throw new ValidationError(`${field} must be a UUID`);
}
