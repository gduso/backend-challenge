import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { newId } from "@/domain/shared/id";
import { initTestOrm, resetTestDatabase, testSql } from "../support/database";

/**
 * Proves that the invariants are enforced by the schema itself — these tests
 * talk to PostgreSQL with raw SQL, bypassing every line of application code.
 */
let sql: SQL;

beforeAll(async () => {
  await resetTestDatabase();
  sql = testSql();
});

afterAll(async () => {
  await sql.close();
});

const now = "2026-12-01T12:00:00Z";

async function insertWallet(tx: SQL, opts: { balance?: string; playerId?: string; currency?: string } = {}) {
  const id = newId();
  await tx`insert into wallets (id, player_id, currency, balance, version, created_at, updated_at)
           values (${id}, ${opts.playerId ?? newId()}, ${opts.currency ?? "BRL"}, ${opts.balance ?? "0.00"}, 1, ${now}, ${now})`;
  return id;
}

async function insertTransaction(
  tx: SQL,
  walletId: string,
  opts: { kind?: string; amount?: string; status?: string; referenceId?: string; referenceExt?: string } = {},
) {
  const id = newId();
  const ext = `ext-${id}`;
  const status = opts.status ?? "PROCESSED";
  const terminal = ["PROCESSED", "REJECTED", "FAILED"].includes(status);
  await tx`insert into wager_transactions (
             id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
             round_id, game_id, kind, amount, currency, reference_external_transaction_id, reference_transaction_id,
             status, failure_code, processed_at, created_at, updated_at)
           values (${id}, 'provider-a', ${ext}, ${"provider-a:" + ext}, 'hash', ${walletId}, ${newId()},
             'round-1', 'game', ${opts.kind ?? "BET"}, ${opts.amount ?? "10.00"}, 'BRL',
             ${opts.referenceExt ?? null}, ${opts.referenceId ?? null},
             ${status}, ${status === "REJECTED" ? "INSUFFICIENT_FUNDS" : null}, ${terminal ? now : null}, ${now}, ${now})`;
  return id;
}

async function insertEntry(
  tx: SQL,
  e: { walletId: string; transactionId: string; direction: string; amount: string; before: string; after: string; version: number },
) {
  await tx`insert into wallet_ledger_entries
             (id, wallet_id, currency, transaction_id, direction, amount, balance_before, balance_after, wallet_version, created_at)
           values (${newId()}, ${e.walletId}, 'BRL', ${e.transactionId}, ${e.direction}, ${e.amount},
                   ${e.before}, ${e.after}, ${e.version}, ${now})`;
}

/** Opens a wallet with 100.00 consistently (wallet + OPENING tx + ledger entry). */
async function openFundedWallet(balance = "100.00") {
  let walletId = "";
  let openingId = "";
  await sql.begin(async (tx) => {
    walletId = await insertWallet(tx, { balance });
    openingId = await insertTransaction(tx, walletId, { kind: "OPENING", amount: balance });
    await insertEntry(tx, {
      walletId,
      transactionId: openingId,
      direction: "CREDIT",
      amount: balance,
      before: "0.00",
      after: balance,
      version: 1,
    });
  });
  return { walletId, openingId };
}

/** Applies a consistent debit: wallet update + transaction + ledger entry. */
async function debit(walletId: string, amount: string, before: string, after: string, version: number) {
  let txId = "";
  await sql.begin(async (tx) => {
    txId = await insertTransaction(tx, walletId, { amount });
    await tx`update wallets set balance = ${after}, version = ${version} where id = ${walletId}`;
    await insertEntry(tx, { walletId, transactionId: txId, direction: "DEBIT", amount, before, after, version });
  });
  return txId;
}

describe("migrations", () => {
  test("are reversible: down to zero and up again", async () => {
    const orm = await initTestOrm();
    try {
      await orm.migrator.down({ to: 0 });
      const [{ count }] = await sql`select count(*)::int as count from information_schema.tables
                                    where table_schema = 'public' and table_name <> 'schema_migrations'`;
      await expect(count).toBe(0);
      await orm.migrator.up();
      await expect(await orm.migrator.getPending()).toHaveLength(0);
    } finally {
      await orm.close(true);
    }
  });
});

describe("wallets", () => {
  test("a consistent opening (wallet + OPENING + CREDIT entry) commits", async () => {
    const { walletId } = await openFundedWallet("100.00");
    const [w] = await sql`select balance, version from wallets where id = ${walletId}`;
    await expect(w.balance).toBe("100.00"); // numeric comes back as an exact string
    await expect(w.version).toBe(1);
  });

  test("balance cannot be negative", async () => {
    await expect(insertWallet(sql, { balance: "-0.01" })).rejects.toThrow(/check/i);
  });

  test("only one wallet per player + currency", async () => {
    const playerId = newId();
    await insertWallet(sql, { playerId, currency: "BRL" });
    await insertWallet(sql, { playerId, currency: "USD" });
    await expect(insertWallet(sql, { playerId, currency: "BRL" })).rejects.toThrow(/wallets_player_currency_uq/);
  });

  test("a funded wallet without its ledger entry is rejected at commit", async () => {
    await expect(sql.begin((tx) => insertWallet(tx, { balance: "50.00" }))).rejects.toThrow(/no ledger entries/);
  });

  test("balance change without a ledger entry is rejected at commit", async () => {
    const { walletId } = await openFundedWallet();
    await expect(
      sql.begin((tx) => tx`update wallets set balance = 90.00, version = 2 where id = ${walletId}`),
    ).rejects.toThrow(/diverges from ledger/);
  });

  test("balance change without version bump is rejected", async () => {
    const { walletId } = await openFundedWallet();
    await expect(sql`update wallets set balance = 90.00 where id = ${walletId}`).rejects.toThrow(/without version/);
  });

  test("wallets cannot be deleted", async () => {
    const { walletId } = await openFundedWallet();
    await expect(sql`delete from wallets where id = ${walletId}`).rejects.toThrow(/append-only/);
  });
});

describe("wallet_ledger_entries", () => {
  test("a consistent debit commits and keeps the chain", async () => {
    const { walletId } = await openFundedWallet("100.00");
    await debit(walletId, "80.00", "100.00", "20.00", 2);
    const [w] = await sql`select balance, version from wallets where id = ${walletId}`;
    await expect(w).toEqual({ balance: "20.00", version: 2 });
  });

  test("entries are immutable: UPDATE, DELETE and TRUNCATE are rejected", async () => {
    await openFundedWallet();
    await expect(sql`update wallet_ledger_entries set amount = 1`).rejects.toThrow(/append-only/);
    await expect(sql`delete from wallet_ledger_entries`).rejects.toThrow(/append-only/);
    await expect(sql`truncate wallet_ledger_entries cascade`).rejects.toThrow(/append-only/);
  });

  test("unbalanced arithmetic is rejected", async () => {
    const { walletId } = await openFundedWallet("100.00");
    await expect(
      sql.begin(async (tx) => {
        const txId = await insertTransaction(tx, walletId);
        await tx`update wallets set balance = 90.00, version = 2 where id = ${walletId}`;
        await insertEntry(tx, { walletId, transactionId: txId, direction: "DEBIT", amount: "10.00", before: "100.00", after: "91.00", version: 2 });
      }),
    ).rejects.toThrow(/ledger_balanced_ck/);
  });

  test("a broken chain (balance_before != previous balance_after) is rejected", async () => {
    const { walletId } = await openFundedWallet("100.00");
    await expect(
      sql.begin(async (tx) => {
        const txId = await insertTransaction(tx, walletId);
        await tx`update wallets set balance = 40.00, version = 2 where id = ${walletId}`;
        await insertEntry(tx, { walletId, transactionId: txId, direction: "DEBIT", amount: "10.00", before: "50.00", after: "40.00", version: 2 });
      }),
    ).rejects.toThrow(/chain broken/);
  });

  test("two entries for the same wallet version are rejected (lost-update guard)", async () => {
    const { walletId } = await openFundedWallet("100.00");
    await debit(walletId, "80.00", "100.00", "20.00", 2);
    await expect(debit(walletId, "80.00", "100.00", "20.00", 2)).rejects.toThrow(/ledger_wallet_version_uq|without version/);
  });

  test("at most one entry per transaction and wallet", async () => {
    const { walletId, openingId } = await openFundedWallet("100.00");
    await expect(
      sql.begin(async (tx) => {
        await tx`update wallets set balance = 200.00, version = 2 where id = ${walletId}`;
        await insertEntry(tx, { walletId, transactionId: openingId, direction: "CREDIT", amount: "100.00", before: "100.00", after: "200.00", version: 2 });
      }),
    ).rejects.toThrow(/ledger_wallet_transaction_uq/);
  });
});

describe("wager_transactions", () => {
  let walletId: string;
  beforeEach(async () => {
    walletId = await insertWallet(sql);
  });

  test("provider + externalTransactionId is unique", async () => {
    const id = await insertTransaction(sql, walletId);
    const [row] = await sql`select provider_id, external_transaction_id from wager_transactions where id = ${id}`;
    await expect(
      sql`insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
            wallet_id, player_id, round_id, game_id, kind, amount, currency, status, created_at, updated_at)
          values (${newId()}, ${row.provider_id}, ${row.external_transaction_id}, 'other-key', 'h', ${walletId},
            ${newId()}, 'r', 'g', 'BET', 1.00, 'BRL', 'PENDING', ${now}, ${now})`,
    ).rejects.toThrow(/wager_tx_provider_external_uq/);
  });

  test("REFUND and ROLLBACK require a reference", async () => {
    await expect(insertTransaction(sql, walletId, { kind: "REFUND", status: "PENDING" })).rejects.toThrow(
      /wager_tx_reference_required_ck/,
    );
  });

  test("REJECTED requires a failure code", async () => {
    await expect(
      sql`insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
            wallet_id, player_id, round_id, game_id, kind, amount, currency, status, processed_at, created_at, updated_at)
          values (${newId()}, 'p', ${newId()}, ${newId()}, 'h', ${walletId}, ${newId()}, 'r', 'g', 'BET', 1.00, 'BRL',
            'REJECTED', ${now}, ${now}, ${now})`,
    ).rejects.toThrow(/wager_tx_failure_code_ck/);
  });

  test("terminal transactions cannot be modified", async () => {
    const id = await insertTransaction(sql, walletId, { status: "PROCESSED" });
    await expect(sql`update wager_transactions set status = 'REJECTED', failure_code = 'X' where id = ${id}`).rejects.toThrow(
      /terminal/,
    );
  });

  test("business columns are immutable even while pending", async () => {
    const id = await insertTransaction(sql, walletId, { status: "PENDING" });
    await expect(sql`update wager_transactions set amount = 99.00 where id = ${id}`).rejects.toThrow(/immutable/);
  });

  test("a transaction can be reversed only once", async () => {
    const betId = await insertTransaction(sql, walletId, { kind: "BET" });
    await insertTransaction(sql, walletId, { kind: "REFUND", referenceId: betId, referenceExt: "x" });
    await expect(
      insertTransaction(sql, walletId, { kind: "ROLLBACK", referenceId: betId, referenceExt: "x" }),
    ).rejects.toThrow(/wager_tx_single_reversal_uq/);
  });

  test("transactions cannot be deleted", async () => {
    const id = await insertTransaction(sql, walletId);
    await expect(sql`delete from wager_transactions where id = ${id}`).rejects.toThrow(/append-only/);
  });
});

describe("inbox_messages", () => {
  test("(consumer_name, message_id) is unique", async () => {
    await sql`insert into inbox_messages values ('wager-consumer', 'msg-1', 'h', ${now}, ${now})`;
    await sql`insert into inbox_messages values ('other-consumer', 'msg-1', 'h', ${now}, ${now})`;
    await expect(sql`insert into inbox_messages values ('wager-consumer', 'msg-1', 'h', ${now}, ${now})`).rejects.toThrow(
      /inbox_messages_pk/,
    );
  });
});
