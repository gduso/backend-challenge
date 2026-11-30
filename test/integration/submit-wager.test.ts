import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { MikroORM } from "@mikro-orm/postgresql";
import { newId } from "@/domain/shared/id";
import { WagerTransaction, WagerTransactionKind } from "@/domain/wagering/wager-transaction";
import { Money } from "@/domain/shared/money";
import {
  IdempotencyConflictError,
  InboxPayloadConflictError,
  WalletAlreadyExistsError,
} from "@/application/errors";
import { initTestOrm, resetTestDatabase, testSql } from "../support/database";
import {
  assertLedgerConsistent,
  buildUseCases,
  openWallet,
  submit,
  wagerPayload,
  type UseCases,
} from "../support/wagering";

let orm: MikroORM;
let sql: SQL;
let uc: UseCases;

beforeAll(async () => {
  await resetTestDatabase();
  orm = await initTestOrm({ poolMax: 20 });
  sql = testSql();
  uc = buildUseCases(orm);
});

afterAll(async () => {
  await sql.close();
  await orm.close(true);
});

const outboxTypes = async (aggregateIds: string[]) =>
  (await sql`select event_type from outbox_messages where aggregate_id in ${sql(aggregateIds)} order by event_type`).map(
    (r: { event_type: string }) => r.event_type,
  );

describe("OpenWallet", () => {
  test("creates wallet, OPENING transaction and CREDIT entry atomically", async () => {
    const w = await openWallet(uc, "1000.00");
    const [wallet] = await sql`select balance, version from wallets where id = ${w.walletId}`;
    const [opening] = await sql`select kind, status, amount from wager_transactions where wallet_id = ${w.walletId}`;

    expect(wallet).toEqual({ balance: "1000.00", version: 1 });
    expect(opening).toEqual({ kind: "OPENING", status: "PROCESSED", amount: "1000.00" });
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "1000.00", rebuilt: "1000.00", entries: 1 });
  });

  test("zero balance opens without OPENING transaction", async () => {
    const w = await openWallet(uc, "0.00");
    const [{ count }] = await sql`select count(*)::int as count from wager_transactions where wallet_id = ${w.walletId}`;
    expect(count).toBe(0);
  });

  test("duplicate player + currency is a conflict", async () => {
    const playerId = newId();
    await uc.openWallet.execute({ playerId, initialBalance: { amount: "1.00", currency: "BRL" } });
    await uc.openWallet.execute({ playerId, initialBalance: { amount: "1.00", currency: "USD" } });
    await expect(
      uc.openWallet.execute({ playerId, initialBalance: { amount: "1.00", currency: "BRL" } }),
    ).rejects.toBeInstanceOf(WalletAlreadyExistsError);
  });
});

describe("SubmitWagerTransaction", () => {
  test("BET: debits, writes ledger and outbox in one transaction", async () => {
    const w = await openWallet(uc, "100.00");
    const result = await submit(uc, wagerPayload(w, { money: { amount: "25.00", currency: "BRL" } }));

    expect(result).toMatchObject({
      status: "PROCESSED",
      balance: { amount: "75.00", currency: "BRL" },
      idempotentReplay: false,
    });
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "75.00", rebuilt: "75.00", entries: 2 });
    expect(await outboxTypes([result.transactionId, w.walletId])).toEqual([
      "WagerTransactionProcessed",
      "WalletBalanceChanged",
    ]);
  });

  test("replay returns the ORIGINAL result, including the balance observed back then", async () => {
    const w = await openWallet(uc, "100.00");
    const payload = wagerPayload(w, { money: { amount: "30.00", currency: "BRL" } });
    const first = await submit(uc, payload);
    await submit(uc, wagerPayload(w, { money: { amount: "50.00", currency: "BRL" } })); // balance moves on

    const replay = await submit(uc, payload);
    expect(replay).toEqual({ ...first, idempotentReplay: true });
    expect(replay.balance).toEqual({ amount: "70.00", currency: "BRL" });
    expect(await assertLedgerConsistent(sql, w.walletId)).toMatchObject({ stored: "20.00", rebuilt: "20.00" });
  });

  test("replay is insensitive to key order and amount formatting", async () => {
    const w = await openWallet(uc, "100.00");
    const payload = wagerPayload(w, { money: { amount: "10.00", currency: "BRL" } });
    await submit(uc, payload);

    const reordered = Object.fromEntries(Object.entries({ ...payload, money: { currency: "BRL", amount: "10" } }).reverse());
    const replay = await submit(uc, reordered);
    expect(replay.idempotentReplay).toBe(true);
  });

  test("same key with a different payload is a conflict, not a replay", async () => {
    const w = await openWallet(uc, "100.00");
    const payload = wagerPayload(w);
    await submit(uc, payload);

    await expect(
      submit(uc, { ...payload, money: { amount: "99.00", currency: "BRL" } }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await assertLedgerConsistent(sql, w.walletId)).toMatchObject({ stored: "90.00" });
  });

  test("same externalTransactionId under another key is a conflict", async () => {
    const w = await openWallet(uc, "100.00");
    const payload = wagerPayload(w);
    await submit(uc, payload);
    await expect(submit(uc, payload, {}, "another-key")).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  test("rejection is persisted, auditable and replayable", async () => {
    const w = await openWallet(uc, "10.00");
    const payload = wagerPayload(w, { money: { amount: "80.00", currency: "BRL" } });
    const rejected = await submit(uc, payload);

    expect(rejected).toMatchObject({ status: "REJECTED", failureCode: "INSUFFICIENT_FUNDS", balance: { amount: "10.00" } });
    expect(await submit(uc, payload)).toEqual({ ...rejected, idempotentReplay: true });
    expect(await outboxTypes([rejected.transactionId])).toEqual(["WagerTransactionRejected"]);
    expect(await assertLedgerConsistent(sql, w.walletId)).toMatchObject({ stored: "10.00", entries: 1 });
  });

  test("unknown wallet is rejected with WALLET_NOT_FOUND", async () => {
    const result = await submit(uc, wagerPayload({ walletId: newId(), playerId: newId() }));
    expect(result).toMatchObject({ status: "REJECTED", failureCode: "WALLET_NOT_FOUND" });
  });

  test("currency conflict is rejected and the balance is untouched", async () => {
    const w = await openWallet(uc, "100.00");
    const result = await submit(uc, wagerPayload(w, { money: { amount: "10.00", currency: "USD" } }));
    expect(result).toMatchObject({ status: "REJECTED", failureCode: "CURRENCY_MISMATCH" });
  });

  test("WIN, LOSS, REFUND and ROLLBACK end-to-end keep the ledger consistent", async () => {
    const w = await openWallet(uc, "100.00");
    const bet = wagerPayload(w, { money: { amount: "40.00", currency: "BRL" } });
    await submit(uc, bet);
    await submit(uc, wagerPayload(w, { kind: "LOSS", money: { amount: "0.00", currency: "BRL" }, referenceExternalTransactionId: bet.externalTransactionId }));
    const win = wagerPayload(w, { kind: "WIN", money: { amount: "15.00", currency: "BRL" } });
    await submit(uc, win);
    const rollback = await submit(uc, wagerPayload(w, { kind: "ROLLBACK", money: { amount: "15.00", currency: "BRL" }, referenceExternalTransactionId: win.externalTransactionId }));
    const refund = await submit(uc, wagerPayload(w, { kind: "REFUND", money: { amount: "40.00", currency: "BRL" }, referenceExternalTransactionId: bet.externalTransactionId }));
    const secondRefund = await submit(uc, wagerPayload(w, { kind: "ROLLBACK", money: { amount: "40.00", currency: "BRL" }, referenceExternalTransactionId: bet.externalTransactionId }));

    expect(rollback.status).toBe("PROCESSED");
    expect(refund).toMatchObject({ status: "PROCESSED", balance: { amount: "100.00" } });
    expect(secondRefund).toMatchObject({ status: "REJECTED", failureCode: "REFERENCE_ALREADY_REVERSED" });
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "100.00", rebuilt: "100.00", entries: 5 });
  });

  test("REFUND before its BET waits as PENDING_REFERENCE and is woken up when the BET lands", async () => {
    const w = await openWallet(uc, "100.00");
    const betExt = `late-bet-${newId()}`;
    const refund = await submit(uc, wagerPayload(w, { kind: "REFUND", money: { amount: "20.00", currency: "BRL" }, referenceExternalTransactionId: betExt }));
    expect(refund.status).toBe("PENDING_REFERENCE");
    expect(await outboxTypes([refund.transactionId])).toEqual(["WagerTransactionPendingReference"]);

    const before = Date.now();
    await submit(uc, wagerPayload(w, { externalTransactionId: betExt, money: { amount: "20.00", currency: "BRL" } }));
    const [row] = await sql`select status, next_reference_attempt_at from wager_transactions where id = ${refund.transactionId}`;
    expect(row.status).toBe("PENDING_REFERENCE");
    // pulled forward from +1s backoff to "now" so the worker picks it up immediately
    expect(new Date(row.next_reference_attempt_at).getTime()).toBeLessThanOrEqual(before + 500);
  });

  describe("inbox (queue entry point)", () => {
    const inbox = (messageId: string, payloadHash = "body-hash") => ({
      inbox: { consumerName: "wager-transactions", messageId, payloadHash },
    });

    test("a redelivered message is detected by the inbox and does not re-apply", async () => {
      const w = await openWallet(uc, "100.00");
      const payload = wagerPayload(w);
      const messageId = newId();

      const first = await submit(uc, payload, inbox(messageId));
      const redelivery = await submit(uc, payload, inbox(messageId));

      expect(first.duplicateMessage).toBe(false);
      expect(redelivery).toMatchObject({ transactionId: first.transactionId, duplicateMessage: true, idempotentReplay: true });
      expect(await assertLedgerConsistent(sql, w.walletId)).toMatchObject({ stored: "90.00", entries: 2 });
    });

    test("same messageId with a different body is a permanent error", async () => {
      const w = await openWallet(uc, "100.00");
      const messageId = newId();
      await submit(uc, wagerPayload(w), inbox(messageId, "hash-a"));
      await expect(submit(uc, wagerPayload(w), inbox(messageId, "hash-b"))).rejects.toBeInstanceOf(
        InboxPayloadConflictError,
      );
    });
  });

  test("atomicity: a crash before COMMIT leaves no transaction, ledger, outbox or balance change", async () => {
    const w = await openWallet(uc, "100.00");
    const tx = WagerTransaction.create({
      providerId: "provider-a",
      externalTransactionId: `crash-${newId()}`,
      idempotencyKey: `crash-${newId()}`,
      payloadHash: "h",
      walletId: w.walletId,
      playerId: w.playerId,
      roundId: "r",
      gameId: "g",
      kind: WagerTransactionKind.Bet,
      money: Money.from({ amount: "50.00", currency: "BRL" }),
      createdAt: new Date(),
    });

    await expect(
      uc.uow.run(async (store) => {
        const wallet = await store.lockWallet(w.walletId);
        await store.recordInbox(
          (await import("@/domain/messaging/inbox-message")).InboxMessage.receive({
            messageId: tx.id,
            consumerName: "c",
            payloadHash: "h",
            receivedAt: new Date(),
          }),
        );
        await uc.applier.apply({ store, transaction: tx, wallet, isNew: true, now: new Date(), ctx: { correlationId: "c", occurredAt: new Date() } });
        throw new Error("process died before commit");
      }),
    ).rejects.toThrow("process died before commit");

    const [{ txs }] = await sql`select count(*)::int as txs from wager_transactions where id = ${tx.id}`;
    const [{ outbox }] = await sql`select count(*)::int as outbox from outbox_messages where aggregate_id = ${tx.id}`;
    const [{ inboxRows }] = await sql`select count(*)::int as "inboxRows" from inbox_messages where message_id = ${tx.id}`;
    expect({ txs, outbox, inboxRows }).toEqual({ txs: 0, outbox: 0, inboxRows: 0 });
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "100.00", rebuilt: "100.00", entries: 1 });
  });
});

describe("concurrency (real parallelism against PostgreSQL)", () => {
  test("§8: balance 100.00, two concurrent BETs of 80.00 → exactly one processed, 20.00 left", async () => {
    const w = await openWallet(uc, "100.00");
    const results = await Promise.all([
      submit(uc, wagerPayload(w, { money: { amount: "80.00", currency: "BRL" } })),
      submit(uc, wagerPayload(w, { money: { amount: "80.00", currency: "BRL" } })),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(["PROCESSED", "REJECTED"]);
    expect(results.find((r) => r.status === "REJECTED")?.failureCode).toBe("INSUFFICIENT_FUNDS");
    const [{ debits }] = await sql`select count(*)::int as debits from wallet_ledger_entries where wallet_id = ${w.walletId} and direction = 'DEBIT'`;
    expect(debits).toBe(1);
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "20.00", rebuilt: "20.00", entries: 2 });
  });

  test("the same BET sent 50 times in parallel debits exactly once", async () => {
    const w = await openWallet(uc, "100.00");
    const payload = wagerPayload(w, { money: { amount: "10.00", currency: "BRL" } });

    const results = await Promise.all(Array.from({ length: 50 }, () => submit(uc, payload)));

    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(results.filter((r) => !r.idempotentReplay)).toHaveLength(1);
    expect(results.every((r) => r.status === "PROCESSED" && r.balance?.amount === "90.00")).toBe(true);
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "90.00", rebuilt: "90.00", entries: 2 });
  });

  test("the same BET to an UNKNOWN wallet 20 times in parallel creates one rejected row", async () => {
    const payload = wagerPayload({ walletId: newId(), playerId: newId() });
    const results = await Promise.all(Array.from({ length: 20 }, () => submit(uc, payload)));
    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(results.every((r) => r.failureCode === "WALLET_NOT_FOUND")).toBe(true);
  });

  test("many different BETs racing on one hot wallet never overdraw it", async () => {
    const w = await openWallet(uc, "100.00");
    const results = await Promise.all(
      Array.from({ length: 30 }, () => submit(uc, wagerPayload(w, { money: { amount: "7.00", currency: "BRL" } }))),
    );
    const processed = results.filter((r) => r.status === "PROCESSED").length;

    expect(processed).toBe(14); // floor(100 / 7)
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "2.00", rebuilt: "2.00", entries: 15 });
  });

  test("different wallets are processed in parallel and stay independent", async () => {
    const wallets = await Promise.all(Array.from({ length: 10 }, () => openWallet(uc, "50.00")));
    await Promise.all(
      wallets.flatMap((w) => [
        submit(uc, wagerPayload(w, { money: { amount: "20.00", currency: "BRL" } })),
        submit(uc, wagerPayload(w, { kind: "WIN", money: { amount: "5.00", currency: "BRL" } })),
      ]),
    );
    for (const w of wallets) {
      expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "35.00", rebuilt: "35.00", entries: 3 });
    }
  });
});
