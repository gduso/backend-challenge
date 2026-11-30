import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { GetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import { newId } from "@/domain/shared/id";
import { resetTestDatabase, testSql } from "../support/database";
import { createTestQueues, sendWagerMessage, wagerEnvelope, type TestQueues } from "../support/sqs";
import { killHard, startAppProcess, stopAll, waitUntil, type AppProcess } from "../support/processes";

/**
 * Real multi-process tests: three separate `bun run src/main.ts` processes
 * share PostgreSQL and the SQS queues — the same topology as docker-compose.
 */
let sql: SQL;
let running: AppProcess[] = [];

beforeAll(async () => {
  await resetTestDatabase();
  sql = testSql();
});

afterEach(async () => {
  await stopAll(running);
  running = [];
});

afterAll(async () => {
  await sql.close();
});

async function startCluster(q: TestQueues, basePort: number, count = 3) {
  running = await Promise.all(
    Array.from({ length: count }, (_, i) => startAppProcess(`proc-${i + 1}`, basePort + i, q.sqsConfig)),
  );
  return running;
}

async function createWallet(app: AppProcess, amount: string) {
  const playerId = newId();
  const res = await fetch(`${app.url}/wallets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId, initialBalance: { amount, currency: "BRL" } }),
  });
  const body = (await res.json()) as { id: string };
  return { walletId: body.id, playerId };
}

function postWager(app: AppProcess, payload: Record<string, unknown>) {
  return fetch(`${app.url}/wagering/transactions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": `${payload.providerId}:${payload.externalTransactionId}`,
    },
    body: JSON.stringify(payload),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, any> }));
}

const wager = (w: { walletId: string; playerId: string }, kind: string, amount: string, ext = `ext-${newId()}`) => ({
  providerId: "provider-a",
  externalTransactionId: ext,
  playerId: w.playerId,
  walletId: w.walletId,
  roundId: "round-1",
  gameId: "fortune-chimp",
  kind,
  money: { amount, currency: "BRL" },
});

async function queueIsEmpty(q: TestQueues): Promise<boolean> {
  const { Attributes } = await q.client.send(
    new GetQueueAttributesCommand({
      QueueUrl: await q.urls.get(q.sqsConfig.queueName),
      AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"],
    }),
  );
  return Attributes?.ApproximateNumberOfMessages === "0" && Attributes?.ApproximateNumberOfMessagesNotVisible === "0";
}

async function outboxIsEmpty(): Promise<boolean> {
  const [{ pending }] = await sql`select count(*)::int as pending from outbox_messages where published_at is null`;
  return pending === 0;
}

/** wallet.balance == ledger rebuild, balance >= 0, and the chain of versions has no gaps. */
async function assertWalletConsistent(walletId: string) {
  const [row] = await sql`
    select w.balance as stored, w.version,
           coalesce(sum(case l.direction when 'CREDIT' then l.amount else -l.amount end), 0)::numeric(20,2) as rebuilt,
           max(l.wallet_version) as last_version
      from wallets w left join wallet_ledger_entries l on l.wallet_id = w.id
     where w.id = ${walletId} group by w.id`;
  expect(row.stored).toBe(row.rebuilt);
  expect(Number(row.stored)).toBeGreaterThanOrEqual(0);
  expect(row.version).toBe(row.last_version);
  return row.stored as string;
}

describe("three application processes", () => {
  test("HTTP and SQS traffic spread over 3 processes keep every invariant", async () => {
    const q = await createTestQueues({ maxReceiveCount: 5 });
    const apps = await startCluster(q, 4101);
    const wallets = await Promise.all(Array.from({ length: 4 }, () => createWallet(apps[0]!, "100.00")));

    // HTTP: per wallet 20 distinct BETs of 7.00 + one BET duplicated 9x, round-robin across processes.
    const httpCalls: Promise<{ status: number; body: Record<string, any> }>[] = [];
    let rr = 0;
    for (const w of wallets) {
      for (let i = 0; i < 20; i++) httpCalls.push(postWager(apps[rr++ % 3]!, wager(w, "BET", "7.00")));
      const dup = wager(w, "BET", "3.00");
      for (let i = 0; i < 9; i++) httpCalls.push(postWager(apps[rr++ % 3]!, dup));
    }

    // SQS: per wallet 10 WINs of 1.00, each message sent twice (broker duplicate).
    const winEnvelopes = wallets.flatMap((w) =>
      Array.from({ length: 10 }, () => wagerEnvelope(wager(w, "WIN", "1.00"))),
    );
    const sends = winEnvelopes.flatMap((e) => [
      sendWagerMessage(q, e, e.data.walletId as string),
      sendWagerMessage(q, e, e.data.walletId as string),
    ]);

    const [responses] = await Promise.all([Promise.all(httpCalls), Promise.all(sends)]);
    expect(responses.every((r) => [200, 201, 422].includes(r.status))).toBe(true);

    await waitUntil(async () => (await queueIsEmpty(q)) && (await outboxIsEmpty()), 60_000, "queue and outbox to drain");

    for (const w of wallets) {
      const stored = await assertWalletConsistent(w.walletId);
      const [counts] = await sql`
        select count(*) filter (where kind = 'BET' and status = 'PROCESSED' and amount = 7.00)::int as bets7,
               count(*) filter (where kind = 'BET' and amount = 3.00)::int as dup_rows,
               count(*) filter (where kind = 'BET' and status = 'PROCESSED' and amount = 3.00)::int as dup_processed,
               count(*) filter (where kind = 'WIN' and status = 'PROCESSED')::int as wins
          from wager_transactions where wallet_id = ${w.walletId}`;
      expect(counts.dup_rows).toBe(1); // 9 parallel copies over 3 processes → one row
      expect(counts.wins).toBe(10); // 20 deliveries → 10 applied
      const expected = (10000 + 10 * 100 - counts.bets7 * 700 - counts.dup_processed * 300) / 100;
      expect(Number(stored)).toBe(expected);
    }

    // Each transaction has exactly its events in the outbox, all published.
    const [{ missing }] = await sql`
      select count(*)::int as missing from wager_transactions t
       where t.kind <> 'OPENING'
         and not exists (select 1 from outbox_messages o where o.aggregate_id = t.id::text)`;
    expect(missing).toBe(0);
  }, 120_000);

  test("a process killed with SIGKILL mid-stream loses nothing and duplicates nothing after restart", async () => {
    const q = await createTestQueues({ maxReceiveCount: 10 });
    const apps = await startCluster(q, 4201);
    const wallets = await Promise.all(Array.from({ length: 3 }, () => createWallet(apps[0]!, "500.00")));

    const envelopes = wallets.flatMap((w) =>
      Array.from({ length: 40 }, (_, i) => wagerEnvelope(wager(w, i % 4 === 0 ? "WIN" : "BET", "2.00"))),
    );
    const sending = Promise.all(envelopes.map((e) => sendWagerMessage(q, e, e.data.walletId as string)));

    await Bun.sleep(400);
    await killHard(apps[1]!); // in-flight messages and DB transactions on proc-2 are cut
    await sending;
    const restarted = await startAppProcess("proc-2-restarted", 4211, q.sqsConfig);
    running[1] = restarted;

    await waitUntil(async () => (await queueIsEmpty(q)) && (await outboxIsEmpty()), 90_000, "recovery to complete");

    const ids = envelopes.map((e) => e.messageId);
    const [{ inbox }] = await sql`select count(*)::int as inbox from inbox_messages where message_id in ${sql(ids)}`;
    expect(inbox).toBe(envelopes.length); // every message consumed exactly once

    const externals = envelopes.map((e) => e.data.externalTransactionId as string);
    const [{ rows, distinct }] = await sql`
      select count(*)::int as rows, count(distinct external_transaction_id)::int as distinct
        from wager_transactions where external_transaction_id in ${sql(externals)}`;
    expect(rows).toBe(envelopes.length);
    expect(distinct).toBe(envelopes.length);

    for (const w of wallets) {
      const stored = await assertWalletConsistent(w.walletId);
      expect(Number(stored)).toBe(500 + 10 * 2 - 30 * 2); // 10 WINs, 30 BETs of 2.00 each
    }
  }, 150_000);

  test("full restart: all processes stop and come back, state is consistent and reconciles", async () => {
    const q = await createTestQueues();
    let apps = await startCluster(q, 4301);
    const w = await createWallet(apps[0]!, "100.00");
    await Promise.all(Array.from({ length: 12 }, (_, i) => postWager(apps[i % 3]!, wager(w, "BET", "9.00"))));

    await stopAll(apps);
    running = [];
    apps = await startCluster(q, 4311);

    const reconciliation = await fetch(`${apps[2]!.url}/wallets/${w.walletId}/reconciliation`, { method: "POST" }).then((r) => r.json()) as Record<string, any>;
    expect(reconciliation).toMatchObject({
      consistent: true,
      storedBalance: { amount: "1.00" }, // 11 × 9.00 accepted, 1 rejected
      difference: { amount: "0.00" },
      checkedEntries: 12,
    });
    await waitUntil(outboxIsEmpty, 30_000, "outbox drained after restart");
  }, 120_000);
});
