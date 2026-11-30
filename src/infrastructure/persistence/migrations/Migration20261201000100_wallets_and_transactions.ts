import { Migration } from "@mikro-orm/migrations";

/**
 * Wallets and wager transactions.
 *
 * Money is stored as numeric(20,2) — exact decimal, returned by the driver as
 * a string and rehydrated as Money. Invariants live in the schema, not only in
 * application code: non-negative balance, one wallet per player+currency,
 * provider-level uniqueness, single reversal per reference and immutable
 * terminal transactions.
 */
export class Migration20261201000100_wallets_and_transactions extends Migration {
  override name = "Migration20261201000100_wallets_and_transactions";

  override up(): void {
    this.addSql(`
      create table wallets (
        id          uuid primary key,
        player_id   uuid not null,
        currency    char(3) not null check (currency ~ '^[A-Z]{3}$'),
        balance     numeric(20, 2) not null check (balance >= 0),
        version     integer not null check (version >= 1),
        created_at  timestamptz not null,
        updated_at  timestamptz not null,
        constraint wallets_player_currency_uq unique (player_id, currency),
        -- target of the ledger's composite FK: ledger currency must equal wallet currency
        constraint wallets_id_currency_uq unique (id, currency)
      );
    `);

    // Identity is immutable; version moves by exactly +1 iff the balance changes.
    this.addSql(`
      create function wallets_guard_update() returns trigger language plpgsql as $$
      begin
        if new.id <> old.id or new.player_id <> old.player_id or new.currency <> old.currency
           or new.created_at <> old.created_at then
          raise exception 'wallet % identity columns are immutable', old.id
            using errcode = 'integrity_constraint_violation';
        end if;
        if new.balance <> old.balance and new.version <> old.version + 1 then
          raise exception 'wallet % balance changed without version % -> %', old.id, old.version, old.version + 1
            using errcode = 'integrity_constraint_violation';
        end if;
        if new.balance = old.balance and new.version <> old.version then
          raise exception 'wallet % version changed without a balance change', old.id
            using errcode = 'integrity_constraint_violation';
        end if;
        return new;
      end $$;
    `);
    this.addSql(`
      create trigger wallets_guard_update before update on wallets
        for each row execute function wallets_guard_update();
    `);
    this.addSql(`
      create function forbid_delete() returns trigger language plpgsql as $$
      begin
        raise exception '% rows are append-only and cannot be deleted', tg_table_name
          using errcode = 'integrity_constraint_violation';
      end $$;
    `);
    this.addSql(`
      create trigger wallets_forbid_delete before delete on wallets
        for each row execute function forbid_delete();
    `);

    this.addSql(`
      create table wager_transactions (
        id                                 uuid primary key,
        provider_id                        text not null check (length(provider_id) between 1 and 100),
        external_transaction_id            text not null check (length(external_transaction_id) between 1 and 200),
        idempotency_key                    text not null check (length(idempotency_key) between 1 and 300),
        payload_hash                       text not null,
        wallet_id                          uuid not null,
        player_id                          uuid not null,
        round_id                           text not null,
        game_id                            text not null,
        kind                               text not null
          check (kind in ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        amount                             numeric(20, 2) not null check (amount >= 0),
        currency                           char(3) not null check (currency ~ '^[A-Z]{3}$'),
        reference_external_transaction_id  text,
        reference_transaction_id           uuid references wager_transactions (id),
        status                             text not null
          check (status in ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        failure_code                       text,
        resulting_balance                  numeric(20, 2) check (resulting_balance >= 0),
        reference_attempts                 integer not null default 0 check (reference_attempts >= 0),
        next_reference_attempt_at          timestamptz,
        processed_at                       timestamptz,
        created_at                         timestamptz not null,
        updated_at                         timestamptz not null,

        constraint wager_tx_provider_external_uq unique (provider_id, external_transaction_id),
        constraint wager_tx_idempotency_key_uq unique (idempotency_key),
        constraint wager_tx_amount_positive_ck check (kind = 'LOSS' or amount > 0),
        constraint wager_tx_reference_required_ck
          check (kind not in ('REFUND', 'ROLLBACK') or reference_external_transaction_id is not null),
        constraint wager_tx_failure_code_ck
          check ((status in ('REJECTED', 'FAILED')) = (failure_code is not null)),
        constraint wager_tx_terminal_processed_at_ck
          check (status not in ('PROCESSED', 'REJECTED', 'FAILED') or processed_at is not null),
        constraint wager_tx_pending_reference_ck
          check (status <> 'PENDING_REFERENCE' or next_reference_attempt_at is not null)
      );
    `);

    // A transaction can be reversed (REFUND or ROLLBACK) at most once.
    this.addSql(`
      create unique index wager_tx_single_reversal_uq on wager_transactions (reference_transaction_id)
        where kind in ('REFUND', 'ROLLBACK') and status = 'PROCESSED';
    `);
    this.addSql(`
      create unique index wager_tx_single_opening_uq on wager_transactions (wallet_id)
        where kind = 'OPENING';
    `);
    // Due-work scan for the PENDING_REFERENCE retry worker.
    this.addSql(`
      create index wager_tx_pending_reference_due_idx on wager_transactions (next_reference_attempt_at)
        where status = 'PENDING_REFERENCE';
    `);
    // Find dependents waiting on a given provider transaction.
    this.addSql(`
      create index wager_tx_reference_lookup_idx
        on wager_transactions (provider_id, reference_external_transaction_id)
        where reference_external_transaction_id is not null;
    `);
    this.addSql(`create index wager_tx_wallet_idx on wager_transactions (wallet_id);`);

    // Business columns are immutable; terminal transactions cannot change at all.
    this.addSql(`
      create function wager_tx_guard_update() returns trigger language plpgsql as $$
      begin
        if old.status in ('PROCESSED', 'REJECTED', 'FAILED') then
          raise exception 'wager transaction % is terminal (%) and cannot be modified', old.id, old.status
            using errcode = 'integrity_constraint_violation';
        end if;
        if (new.id, new.provider_id, new.external_transaction_id, new.idempotency_key, new.payload_hash,
            new.wallet_id, new.player_id, new.round_id, new.game_id, new.kind, new.amount, new.currency,
            new.reference_external_transaction_id, new.created_at)
           is distinct from
           (old.id, old.provider_id, old.external_transaction_id, old.idempotency_key, old.payload_hash,
            old.wallet_id, old.player_id, old.round_id, old.game_id, old.kind, old.amount, old.currency,
            old.reference_external_transaction_id, old.created_at) then
          raise exception 'wager transaction % business columns are immutable', old.id
            using errcode = 'integrity_constraint_violation';
        end if;
        return new;
      end $$;
    `);
    this.addSql(`
      create trigger wager_tx_guard_update before update on wager_transactions
        for each row execute function wager_tx_guard_update();
    `);
    this.addSql(`
      create trigger wager_tx_forbid_delete before delete on wager_transactions
        for each row execute function forbid_delete();
    `);
  }

  override down(): void {
    this.addSql(`drop table if exists wager_transactions;`);
    this.addSql(`drop function if exists wager_tx_guard_update();`);
    this.addSql(`drop table if exists wallets;`);
    this.addSql(`drop function if exists wallets_guard_update();`);
    this.addSql(`drop function if exists forbid_delete();`);
  }
}
