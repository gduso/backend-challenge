import { Migration } from "@mikro-orm/migrations";

/**
 * Append-only wallet ledger.
 *
 * - UPDATE/DELETE/TRUNCATE are rejected by triggers: entries are immutable.
 * - The arithmetic of every entry is checked by a CHECK constraint.
 * - (wallet_id, wallet_version) is unique: two concurrent writers can never
 *   both produce the same next version, which turns a lost update into a
 *   failed commit.
 * - Deferred constraint triggers verify, at COMMIT time, that the materialised
 *   wallet balance equals the last ledger entry and that the chain of entries
 *   has no gaps (each balance_before == previous balance_after).
 */
export class Migration20261201000200_wallet_ledger extends Migration {
  override name = "Migration20261201000200_wallet_ledger";

  override up(): void {
    this.addSql(`
      create table wallet_ledger_entries (
        id              uuid primary key,
        wallet_id       uuid not null,
        currency        char(3) not null,
        transaction_id  uuid not null references wager_transactions (id),
        direction       text not null check (direction in ('DEBIT', 'CREDIT')),
        amount          numeric(20, 2) not null check (amount > 0),
        balance_before  numeric(20, 2) not null check (balance_before >= 0),
        balance_after   numeric(20, 2) not null check (balance_after >= 0),
        wallet_version  integer not null check (wallet_version >= 1),
        created_at      timestamptz not null,

        constraint ledger_wallet_currency_fk
          foreign key (wallet_id, currency) references wallets (id, currency),
        constraint ledger_wallet_transaction_uq unique (wallet_id, transaction_id),
        constraint ledger_wallet_version_uq unique (wallet_id, wallet_version),
        constraint ledger_balanced_ck check (
          balance_after = case direction
            when 'CREDIT' then balance_before + amount
            else balance_before - amount
          end
        )
      );
    `);
    // Stable cursor pagination: ids are UUIDv7, so (wallet_id, id) is time-ordered.
    this.addSql(`create index ledger_wallet_cursor_idx on wallet_ledger_entries (wallet_id, id);`);

    this.addSql(`
      create function ledger_forbid_mutation() returns trigger language plpgsql as $$
      begin
        raise exception 'wallet_ledger_entries is append-only (% rejected)', tg_op
          using errcode = 'integrity_constraint_violation';
      end $$;
    `);
    this.addSql(`
      create trigger ledger_forbid_update_delete before update or delete on wallet_ledger_entries
        for each row execute function ledger_forbid_mutation();
    `);
    this.addSql(`
      create trigger ledger_forbid_truncate before truncate on wallet_ledger_entries
        for each statement execute function ledger_forbid_mutation();
    `);

    // Each new entry must continue the chain of the previous one.
    this.addSql(`
      create function ledger_check_chain() returns trigger language plpgsql as $$
      declare
        previous_after numeric(20, 2);
      begin
        select balance_after into previous_after
          from wallet_ledger_entries
         where wallet_id = new.wallet_id and wallet_version < new.wallet_version
         order by wallet_version desc
         limit 1;

        if coalesce(previous_after, 0) <> new.balance_before then
          raise exception 'ledger chain broken for wallet %: balance_before % <> previous balance_after %',
            new.wallet_id, new.balance_before, coalesce(previous_after, 0)
            using errcode = 'integrity_constraint_violation';
        end if;
        return null;
      end $$;
    `);
    this.addSql(`
      create constraint trigger ledger_check_chain after insert on wallet_ledger_entries
        deferrable initially deferred
        for each row execute function ledger_check_chain();
    `);

    // The materialised balance must match the latest ledger entry. Fired both
    // by ledger inserts and by wallet changes, so neither side can move alone.
    this.addSql(`
      create function wallets_check_ledger() returns trigger language plpgsql as $$
      declare
        target_wallet uuid;
        w record;
        last_entry record;
      begin
        if tg_table_name = 'wallets' then
          target_wallet := new.id;
        else
          target_wallet := new.wallet_id;
        end if;

        select id, balance, version into w from wallets where id = target_wallet;

        select balance_after, wallet_version into last_entry
          from wallet_ledger_entries
         where wallet_id = w.id
         order by wallet_version desc
         limit 1;

        if last_entry is null then
          if w.balance <> 0 then
            raise exception 'wallet % has balance % but no ledger entries', w.id, w.balance
              using errcode = 'integrity_constraint_violation';
          end if;
        elsif last_entry.balance_after <> w.balance or last_entry.wallet_version <> w.version then
          raise exception 'wallet % (balance %, version %) diverges from ledger (balance %, version %)',
            w.id, w.balance, w.version, last_entry.balance_after, last_entry.wallet_version
            using errcode = 'integrity_constraint_violation';
        end if;
        return null;
      end $$;
    `);
    this.addSql(`
      create constraint trigger ledger_matches_wallet after insert on wallet_ledger_entries
        deferrable initially deferred
        for each row execute function wallets_check_ledger();
    `);
    this.addSql(`
      create constraint trigger wallet_matches_ledger after insert or update of balance, version on wallets
        deferrable initially deferred
        for each row execute function wallets_check_ledger();
    `);
  }

  override down(): void {
    this.addSql(`drop trigger if exists wallet_matches_ledger on wallets;`);
    this.addSql(`drop table if exists wallet_ledger_entries;`);
    this.addSql(`drop function if exists wallets_check_ledger();`);
    this.addSql(`drop function if exists ledger_check_chain();`);
    this.addSql(`drop function if exists ledger_forbid_mutation();`);
  }
}
