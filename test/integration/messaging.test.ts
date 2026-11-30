import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { MikroORM } from "@mikro-orm/postgresql";
import { newId } from "@/domain/shared/id";
import { systemClock, type EventPublisher, type UnitOfWork } from "@/application/ports";
import { noopLogger, noopMetrics } from "@/application/observability";
import { TransientInfrastructureError } from "@/application/errors";
import { ConsumeWagerMessage } from "@/application/messaging/consume-wager-message";
import { PublishOutbox } from "@/application/messaging/publish-outbox";
import { ProcessPendingReferences } from "@/application/wagering/process-pending-references";
import { SubmitWagerTransaction } from "@/application/wagering/submit-wager-transaction";
import { WagerApplier } from "@/application/wagering/wager-applier";
import { SqsWagerConsumer } from "@/infrastructure/messaging/sqs-wager-consumer";
import { SqsEventPublisher } from "@/infrastructure/messaging/sqs-event-publisher";
import { MikroOrmUnitOfWork } from "@/infrastructure/persistence/mikro-orm-unit-of-work";
import { initTestOrm, resetTestDatabase, testSql } from "../support/database";
import { assertLedgerConsistent, buildUseCases, openWallet, submit, wagerPayload, type UseCases } from "../support/wagering";
import { createTestQueues, drain, sendWagerMessage, wagerEnvelope, type TestQueues } from "../support/sqs";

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

function consumerFor(q: TestQueues, submitUseCase: SubmitWagerTransaction = uc.submit) {
  const handler = new ConsumeWagerMessage(submitUseCase, q.sqsConfig.consumerName, noopLogger, noopMetrics);
  return { handler, consumer: new SqsWagerConsumer(q.client, q.urls, handler, q.sqsConfig, noopLogger, noopMetrics) };
}

const outboxFor = (uow: UnitOfWork, publisher: EventPublisher, batchSize = 50) =>
  new PublishOutbox(uow, publisher, systemClock, noopLogger, noopMetrics, {
    batchSize,
    backoff: { baseDelayMs: 1, maxDelayMs: 1 },
  });

const debits = async (walletId: string) =>
  (await sql`select count(*)::int as n from wallet_ledger_entries where wallet_id = ${walletId} and direction = 'DEBIT'`)[0].n;

describe("SQS consumer", () => {
  test("processes a message through the same use case and acks it after commit", async () => {
    const q = await createTestQueues();
    const { consumer } = consumerFor(q);
    const w = await openWallet(uc, "100.00");

    await sendWagerMessage(q, wagerEnvelope(wagerPayload(w, { money: { amount: "25.00", currency: "BRL" } })));
    expect(await consumer.pollOnce(1)).toBe(1);

    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "75.00", rebuilt: "75.00", entries: 2 });
    expect(await drain(q, q.sqsConfig.queueName, 2)).toHaveLength(0); // deleted (acked)
  });

  test("the same message delivered twice is applied once (persistent inbox)", async () => {
    const q = await createTestQueues();
    const { consumer } = consumerFor(q);
    const w = await openWallet(uc, "100.00");
    const envelope = wagerEnvelope(wagerPayload(w));

    await sendWagerMessage(q, envelope);
    await sendWagerMessage(q, envelope); // broker-level duplicate: new SQS id, same envelope messageId
    while ((await consumer.pollOnce(1)) > 0) {}

    expect(await debits(w.walletId)).toBe(1);
    const [{ n }] = await sql`select count(*)::int as n from inbox_messages where message_id = ${envelope.messageId}`;
    expect(n).toBe(1);
  });

  test("worker dies AFTER commit and BEFORE ack: redelivery is acked without re-applying", async () => {
    const q = await createTestQueues();
    const { handler, consumer } = consumerFor(q);
    const w = await openWallet(uc, "100.00");
    const envelope = wagerEnvelope(wagerPayload(w, { money: { amount: "40.00", currency: "BRL" } }));

    // 1st delivery: the use case commits, then the process "dies" — no DeleteMessage.
    const first = await handler.handle({ body: JSON.stringify(envelope), receiveCount: 1 });
    expect(first.action).toBe("ack");
    await sendWagerMessage(q, envelope); // the broker redelivers it

    // A fresh worker picks it up.
    expect(await consumer.pollOnce(1)).toBe(1);
    expect(await debits(w.walletId)).toBe(1);
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "60.00", rebuilt: "60.00", entries: 2 });
    expect(await drain(q, q.sqsConfig.queueName, 2)).toHaveLength(0);
  });

  test("a business rejection is terminal: acked, not retried", async () => {
    const q = await createTestQueues();
    const { consumer } = consumerFor(q);
    const w = await openWallet(uc, "10.00");
    await sendWagerMessage(q, wagerEnvelope(wagerPayload(w, { money: { amount: "80.00", currency: "BRL" } })));

    await consumer.pollOnce(1);
    expect(await drain(q, q.sqsConfig.queueName, 2)).toHaveLength(0);
    expect(await drain(q, q.sqsConfig.dlqName, 2)).toHaveLength(0);
  });

  test.each([
    ["MALFORMED_JSON", "{not json"],
    ["INVALID_ENVELOPE", JSON.stringify({ hello: "world" })],
    ["INVALID_PAYLOAD", JSON.stringify(wagerEnvelope({ providerId: "p", kind: "BET", money: { amount: "1e3", currency: "BRL" } }))],
  ])("permanent error %s goes straight to the DLQ with its reason", async (reason, body) => {
    const q = await createTestQueues();
    const { consumer } = consumerFor(q);
    await sendWagerMessage(q, body);

    await consumer.pollOnce(1);
    const dead = await drain(q, q.sqsConfig.dlqName);
    expect(dead).toHaveLength(1);
    expect(dead[0]!.MessageAttributes?.deadLetterReason?.StringValue).toBe(reason);
    expect(dead[0]!.Body).toBe(body); // original payload preserved for replay
  });

  test("transient failures are retried, then dead-lettered by the broker after maxReceiveCount", async () => {
    const q = await createTestQueues({ maxReceiveCount: 2 });
    const failingUow: UnitOfWork = {
      run: async () => {
        throw new TransientInfrastructureError("database down");
      },
    };
    const { consumer } = consumerFor(q, new SubmitWagerTransaction(failingUow, uc.applier, systemClock));
    const w = await openWallet(uc, "100.00");
    await sendWagerMessage(q, wagerEnvelope(wagerPayload(w)));

    expect(await consumer.pollOnce(1)).toBe(1); // receive 1 → retry
    expect(await consumer.pollOnce(1)).toBe(1); // receive 2 → retry (limit reached)
    expect(await consumer.pollOnce(1)).toBe(0); // broker moved it to the DLQ

    expect(await drain(q, q.sqsConfig.dlqName)).toHaveLength(1);
    expect(await debits(w.walletId)).toBe(0);
  });

  test("a transient failure followed by recovery processes the message exactly once", async () => {
    const q = await createTestQueues({ maxReceiveCount: 5 });
    let calls = 0;
    const flakyUow: UnitOfWork = {
      run: (work) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new TransientInfrastructureError("blip"));
        return uc.uow.run(work);
      },
    };
    const { consumer } = consumerFor(q, new SubmitWagerTransaction(flakyUow, uc.applier, systemClock));
    const w = await openWallet(uc, "100.00");
    await sendWagerMessage(q, wagerEnvelope(wagerPayload(w)));

    await consumer.pollOnce(1); // fails, visibility reset to 0
    await consumer.pollOnce(1); // succeeds
    expect(await debits(w.walletId)).toBe(1);
    expect(await drain(q, q.sqsConfig.queueName, 2)).toHaveLength(0);
  });

  test("stop() lets an in-flight message finish (graceful SIGTERM)", async () => {
    const q = await createTestQueues();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowSubmit = {
      execute: async (...args: Parameters<SubmitWagerTransaction["execute"]>) => {
        await gate;
        return uc.submit.execute(...args);
      },
    } as unknown as SubmitWagerTransaction;
    const { consumer } = consumerFor(q, slowSubmit);
    const w = await openWallet(uc, "100.00");
    await sendWagerMessage(q, wagerEnvelope(wagerPayload(w)));

    const polling = consumer.pollOnce(1);
    await Bun.sleep(300);
    const stopping = (async () => {
      (consumer as unknown as { running: boolean }).running = true; // as if start() had been called
      await consumer.stop();
    })();
    release();
    await Promise.all([polling, stopping]);

    expect(await debits(w.walletId)).toBe(1);
    expect(await drain(q, q.sqsConfig.queueName, 2)).toHaveLength(0);
  });
});

describe("transactional outbox", () => {
  test("the process dies after COMMIT and before publishing: another instance publishes later", async () => {
    const q = await createTestQueues();
    const w = await openWallet(uc, "100.00");
    const result = await submit(uc, wagerPayload(w)); // committed; nobody published yet

    // "another instance" with its own ORM/connection pool
    const otherOrm = await initTestOrm();
    try {
      const publisher = outboxFor(new MikroOrmUnitOfWork(otherOrm), new SqsEventPublisher(q.client, q.urls, q.sqsConfig.eventsQueueName));
      while ((await publisher.publishBatch()).claimed > 0) {}
    } finally {
      await otherOrm.close(true);
    }

    const events = (await drain(q, q.sqsConfig.eventsQueueName)).map((m) => JSON.parse(m.Body!));
    const mine = events.filter((e) => e.aggregateId === result.transactionId || e.aggregateId === w.walletId);
    expect(mine.map((e) => e.eventType).sort()).toEqual(["WagerTransactionProcessed", "WalletBalanceChanged"]);
    const [{ pending }] = await sql`select count(*)::int as pending from outbox_messages where published_at is null`;
    expect(pending).toBe(0);
  });

  test("two concurrent publishers never claim the same row and publish every event", async () => {
    const q = await createTestQueues();
    await drainOutboxSilently();
    const w = await openWallet(uc, "1000.00");
    await Promise.all(Array.from({ length: 20 }, () => submit(uc, wagerPayload(w, { money: { amount: "1.00", currency: "BRL" } }))));
    const [{ expected }] = await sql`select count(*)::int as expected from outbox_messages where published_at is null`;

    const seen: string[] = [];
    const recording = (inner: EventPublisher): EventPublisher => ({
      publish: async (m) => {
        seen.push(m.id);
        await Bun.sleep(5); // widen the race window
        await inner.publish(m);
      },
    });
    const sqsPublisher = new SqsEventPublisher(q.client, q.urls, q.sqsConfig.eventsQueueName);
    const ormA = await initTestOrm();
    const ormB = await initTestOrm();
    try {
      const a = outboxFor(new MikroOrmUnitOfWork(ormA), recording(sqsPublisher), 5);
      const b = outboxFor(new MikroOrmUnitOfWork(ormB), recording(sqsPublisher), 5);
      const run = async (p: PublishOutbox) => {
        while ((await p.publishBatch()).claimed > 0) {}
      };
      await Promise.all([run(a), run(b)]);
    } finally {
      await Promise.all([ormA.close(true), ormB.close(true)]);
    }

    expect(seen).toHaveLength(expected);
    expect(new Set(seen).size).toBe(expected); // no row was published twice
    const [{ pending }] = await sql`select count(*)::int as pending from outbox_messages where published_at is null`;
    expect(pending).toBe(0);
  });

  test("crash after the broker accepted but before marking published → republished with the SAME eventId", async () => {
    const q = await createTestQueues();
    await drainOutboxSilently();
    const w = await openWallet(uc, "100.00");
    await submit(uc, wagerPayload(w));

    const sqsPublisher = new SqsEventPublisher(q.client, q.urls, q.sqsConfig.eventsQueueName);
    const sent: string[] = [];
    // publishes to SQS, then the transaction never commits
    await expect(
      uc.uow.run(async (store) => {
        for (const m of await store.claimDueOutbox(new Date(), 50)) {
          await sqsPublisher.publish(m);
          sent.push(m.id);
        }
        throw new Error("crashed before COMMIT");
      }),
    ).rejects.toThrow("crashed before COMMIT");

    await outboxFor(uc.uow, { publish: async (m) => void sent.push(m.id) }).publishBatch();

    expect(sent.length).toBeGreaterThan(0);
    const ids = new Set(sent);
    expect(sent.length).toBe(ids.size * 2); // each event went out twice, with an identical id
  });

  test("a failing broker schedules a retry with backoff instead of losing the event", async () => {
    await drainOutboxSilently();
    const w = await openWallet(uc, "100.00");
    await submit(uc, wagerPayload(w));

    const result = await outboxFor(uc.uow, { publish: async () => Promise.reject(new Error("sqs down")) }).publishBatch();
    expect(result.failed).toBeGreaterThan(0);
    const rows = await sql`select attempts, last_error, published_at from outbox_messages where published_at is null`;
    expect(rows.every((r: any) => r.attempts === 1 && r.last_error === "sqs down")).toBe(true);
  });
});

describe("PENDING_REFERENCE worker", () => {
  const worker = (retry = uc.applier) =>
    new ProcessPendingReferences(uc.uow, retry, systemClock, noopLogger, noopMetrics, 100);

  test("ROLLBACK delivered before its BET is applied once the BET arrives", async () => {
    const w = await openWallet(uc, "100.00");
    const betExt = `bet-${newId()}`;
    const rollback = await submit(uc, wagerPayload(w, { kind: "ROLLBACK", money: { amount: "30.00", currency: "BRL" }, referenceExternalTransactionId: betExt }));
    expect(rollback.status).toBe("PENDING_REFERENCE");

    await submit(uc, wagerPayload(w, { externalTransactionId: betExt, money: { amount: "30.00", currency: "BRL" } }));
    await worker().runOnce();

    const [row] = await sql`select status from wager_transactions where id = ${rollback.transactionId}`;
    expect(row.status).toBe("PROCESSED");
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "100.00", rebuilt: "100.00", entries: 3 });
  });

  test("an exhausted retry budget rejects with REFERENCE_NOT_FOUND and publishes the rejection", async () => {
    const w = await openWallet(uc, "100.00");
    const impatient = new WagerApplier({ baseDelayMs: 0, maxDelayMs: 0, maxAttempts: 2 });
    const submitter = new SubmitWagerTransaction(uc.uow, impatient, systemClock);
    const pending = await submitter.execute(
      (await import("@/application/wagering/submit-command")).parseSubmitCommand(
        wagerPayload(w, { kind: "REFUND", money: { amount: "5.00", currency: "BRL" }, referenceExternalTransactionId: "ghost" }),
        `k-${newId()}`,
      ),
      { correlationId: "c" },
    );

    await worker(impatient).runOnce(); // attempt 2 → still pending
    await worker(impatient).runOnce(); // budget exhausted → rejected

    const [row] = await sql`select status, failure_code, reference_attempts from wager_transactions where id = ${pending.transactionId}`;
    expect(row).toEqual({ status: "REJECTED", failure_code: "REFERENCE_NOT_FOUND", reference_attempts: 2 });
    const types = (await sql`select event_type from outbox_messages where aggregate_id = ${pending.transactionId}`).map((r: any) => r.event_type);
    expect(types.sort()).toEqual(["WagerTransactionPendingReference", "WagerTransactionRejected"]);
  });

  test("two workers racing over the same due rows apply each one once", async () => {
    const w = await openWallet(uc, "100.00");
    const betExt = `bet-${newId()}`;
    for (let i = 0; i < 1; i++) {
      await submit(uc, wagerPayload(w, { kind: "REFUND", money: { amount: "10.00", currency: "BRL" }, referenceExternalTransactionId: betExt }));
    }
    await submit(uc, wagerPayload(w, { externalTransactionId: betExt, money: { amount: "10.00", currency: "BRL" } }));

    const otherOrm = await initTestOrm();
    try {
      const other = new ProcessPendingReferences(new MikroOrmUnitOfWork(otherOrm), uc.applier, systemClock, noopLogger, noopMetrics, 100);
      await Promise.all([worker().runOnce(), other.runOnce()]);
    } finally {
      await otherOrm.close(true);
    }
    expect(await assertLedgerConsistent(sql, w.walletId)).toEqual({ stored: "100.00", rebuilt: "100.00", entries: 3 });
  });
});

/** Marks every currently pending outbox row as published so a test starts from a clean slate. */
async function drainOutboxSilently(): Promise<void> {
  const noop = outboxFor(uc.uow, { publish: async () => {} });
  while ((await noop.publishBatch()).claimed > 0) {}
}
