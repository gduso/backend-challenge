import type { MikroORM } from "@mikro-orm/postgresql";
import { Money } from "@/domain/shared/money";
import type { Wallet } from "@/domain/wallet/wallet";
import type { WalletLedgerEntry } from "@/domain/wallet/wallet-ledger-entry";
import type { WagerTransaction } from "@/domain/wagering/wager-transaction";
import type { WageringReadModel } from "@/application/queries";
import { LedgerEntryRecord, WagerTransactionRecord, WalletRecord } from "./entities";
import { ledgerEntryToDomain, transactionToDomain, walletToDomain } from "./mappers";
import { translateDriverError } from "./mikro-orm-unit-of-work";

/** Read-only queries. Each call uses a fresh fork so nothing leaks between requests. */
export class MikroOrmReadModel implements WageringReadModel {
  constructor(private readonly orm: MikroORM) {}

  findWallet(walletId: string): Promise<Wallet | null> {
    return this.query(async (em) => {
      const record = await em.findOne(WalletRecord, { id: walletId });
      return record ? walletToDomain(record) : null;
    });
  }

  ledgerPage(walletId: string, afterId: string | undefined, limit: number): Promise<WalletLedgerEntry[]> {
    return this.query(async (em) => {
      const records = await em.find(
        LedgerEntryRecord,
        { wallet: walletId, ...(afterId ? { id: { $gt: afterId } } : {}) },
        { orderBy: { id: "asc" }, limit },
      );
      return records.map(ledgerEntryToDomain);
    });
  }

  findTransaction(id: string): Promise<WagerTransaction | null> {
    return this.query(async (em) => {
      const record = await em.findOne(WagerTransactionRecord, { id });
      return record ? transactionToDomain(record) : null;
    });
  }

  findTransactionByProviderExternal(providerId: string, externalId: string): Promise<WagerTransaction | null> {
    return this.query(async (em) => {
      const record = await em.findOne(WagerTransactionRecord, { providerId, externalTransactionId: externalId });
      return record ? transactionToDomain(record) : null;
    });
  }

  balanceSnapshot(walletId: string): Promise<{ stored: Money; calculated: Money; entries: number } | null> {
    return this.query(async (em) => {
      // One statement = one snapshot: stored and calculated are mutually consistent.
      const [row] = await em.execute<{ currency: string; stored: string; calculated: string; entries: number }[]>(
        `select w.currency,
                w.balance::text as stored,
                coalesce(sum(case l.direction when 'CREDIT' then l.amount else -l.amount end), 0)::numeric(20,2)::text
                  as calculated,
                count(l.id)::int as entries
           from wallets w
           left join wallet_ledger_entries l on l.wallet_id = w.id
          where w.id = ?
          group by w.id`,
        [walletId],
      );
      if (!row) return null;
      return {
        stored: Money.fromSigned({ amount: row.stored, currency: row.currency }),
        calculated: Money.fromSigned({ amount: row.calculated, currency: row.currency }),
        entries: Number(row.entries),
      };
    });
  }

  outboxLagSeconds(): Promise<number> {
    return this.query(async (em) => {
      const [row] = await em.execute<{ lag: string | null }[]>(
        `select extract(epoch from now() - min(occurred_at))::text as lag
           from outbox_messages where published_at is null`,
      );
      return row?.lag ? Math.max(0, Number(row.lag)) : 0;
    });
  }

  ping(): Promise<void> {
    return this.query(async (em) => {
      await em.execute("select 1");
    });
  }

  private async query<T>(fn: (em: ReturnType<MikroORM["em"]["fork"]>) => Promise<T>): Promise<T> {
    try {
      return await fn(this.orm.em.fork());
    } catch (error) {
      throw translateDriverError(error);
    }
  }
}
