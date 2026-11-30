import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { newId } from "@/domain/shared/id";
import { resetTestDatabase } from "../support/database";
import { startTestServer, type TestServer } from "../support/http";

let server: TestServer;

beforeAll(async () => {
  await resetTestDatabase();
  server = await startTestServer();
});

afterAll(async () => {
  await server.close();
});

async function createWallet(amount = "1000.00") {
  const playerId = newId();
  const res = await server.request("POST", "/wallets", { playerId, initialBalance: { amount, currency: "BRL" } });
  expect(res.status).toBe(201);
  return { walletId: res.body.id as string, playerId };
}

function wager(w: { walletId: string; playerId: string }, overrides: Record<string, unknown> = {}) {
  return {
    providerId: "provider-a",
    externalTransactionId: `tx-${newId()}`,
    playerId: w.playerId,
    walletId: w.walletId,
    roundId: "round-987",
    gameId: "fortune-chimp",
    kind: "BET",
    money: { amount: "25.00", currency: "BRL" },
    ...overrides,
  };
}

const post = (body: Record<string, unknown>, key = `${body.providerId}:${body.externalTransactionId}`) =>
  server.request("POST", "/wagering/transactions", body, { "idempotency-key": key });

describe("POST /wallets", () => {
  test("201 with the contract shape", async () => {
    const playerId = newId();
    const res = await server.request("POST", "/wallets", { playerId, initialBalance: { amount: "1000.00", currency: "BRL" } });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: expect.any(String), playerId, balance: { amount: "1000.00", currency: "BRL" }, version: 1 });
  });

  test("409 for a duplicate player + currency", async () => {
    const playerId = newId();
    const body = { playerId, initialBalance: { amount: "1.00", currency: "BRL" } };
    await server.request("POST", "/wallets", body);
    const res = await server.request("POST", "/wallets", body);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("WALLET_ALREADY_EXISTS");
  });

  test("400 for a numeric amount (money must be a decimal string)", async () => {
    const res = await server.request("POST", "/wallets", { playerId: newId(), initialBalance: { amount: 10, currency: "BRL" } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("POST /wagering/transactions — status codes", () => {
  test("201 PROCESSED, then 200 on idempotent replay with the same body", async () => {
    const w = await createWallet("1000.00");
    const body = wager(w);

    const first = await post(body);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({
      transactionId: expect.any(String),
      status: "PROCESSED",
      balance: { amount: "975.00", currency: "BRL" },
      idempotentReplay: false,
    });

    const replay = await post(body);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ ...first.body, idempotentReplay: true });
  });

  test("409 for the same key with a different payload", async () => {
    const w = await createWallet();
    const body = wager(w);
    await post(body);
    const res = await post({ ...body, money: { amount: "26.00", currency: "BRL" } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  test("422 for a business rejection, with a machine-readable failureCode", async () => {
    const w = await createWallet("10.00");
    const res = await post(wager(w, { money: { amount: "80.00", currency: "BRL" } }));
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ status: "REJECTED", failureCode: "INSUFFICIENT_FUNDS", balance: { amount: "10.00" } });
  });

  test("202 when the reference has not arrived yet", async () => {
    const w = await createWallet();
    const res = await post(wager(w, { kind: "REFUND", referenceExternalTransactionId: "not-yet" }));
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("PENDING_REFERENCE");
  });

  test.each([
    ["missing Idempotency-Key", (b: Record<string, unknown>) => server.request("POST", "/wagering/transactions", b)],
    ["OPENING is internal", (b: Record<string, unknown>) => post({ ...b, kind: "OPENING" })],
    ["3 decimal places", (b: Record<string, unknown>) => post({ ...b, money: { amount: "1.001", currency: "BRL" } })],
    ["scientific notation", (b: Record<string, unknown>) => post({ ...b, money: { amount: "1e2", currency: "BRL" } })],
    ["REFUND without reference", (b: Record<string, unknown>) => post({ ...b, kind: "REFUND" })],
    ["walletId not a UUID", (b: Record<string, unknown>) => post({ ...b, walletId: "abc" })],
  ])("400 for %s", async (_label, send) => {
    const w = await createWallet();
    const res = await send(wager(w));
    expect(res.status).toBe(400);
  });
});

describe("queries", () => {
  test("GET wallet, transaction by id and by provider id", async () => {
    const w = await createWallet("100.00");
    const body = wager(w, { money: { amount: "40.00", currency: "BRL" } });
    const { body: submitted } = await post(body);

    const wallet = await server.request("GET", `/wallets/${w.walletId}`);
    expect(wallet.body).toMatchObject({ id: w.walletId, balance: { amount: "60.00", currency: "BRL" }, version: 2 });

    const byId = await server.request("GET", `/wagering/transactions/${submitted.transactionId}`);
    const byProvider = await server.request("GET", `/providers/provider-a/wagering/transactions/${body.externalTransactionId}`);
    expect(byId.status).toBe(200);
    expect(byId.body).toEqual(byProvider.body);
    expect(byId.body).toMatchObject({ kind: "BET", status: "PROCESSED", money: { amount: "40.00", currency: "BRL" } });
  });

  test("404 for unknown resources", async () => {
    expect((await server.request("GET", `/wallets/${newId()}`)).status).toBe(404);
    expect((await server.request("GET", `/wagering/transactions/${newId()}`)).status).toBe(404);
    expect((await server.request("GET", `/providers/provider-a/wagering/transactions/nope`)).status).toBe(404);
  });

  test("ledger pagination with a stable opaque cursor", async () => {
    const w = await createWallet("100.00");
    for (let i = 0; i < 4; i++) await post(wager(w, { money: { amount: "1.00", currency: "BRL" } }));

    const page1 = await server.request("GET", `/wallets/${w.walletId}/ledger?limit=2`);
    // a new entry appended between pages must not shift what page 2 returns
    await post(wager(w, { money: { amount: "1.00", currency: "BRL" } }));
    const page2 = await server.request("GET", `/wallets/${w.walletId}/ledger?limit=2&cursor=${page1.body.nextCursor}`);
    const page3 = await server.request("GET", `/wallets/${w.walletId}/ledger?limit=2&cursor=${page2.body.nextCursor}`);

    expect(page1.body.items.map((e: any) => e.balanceAfter.amount)).toEqual(["100.00", "99.00"]);
    expect(page2.body.items.map((e: any) => e.balanceAfter.amount)).toEqual(["98.00", "97.00"]);
    expect(page3.body.items.map((e: any) => e.balanceAfter.amount)).toEqual(["96.00", "95.00"]);
    expect(page3.body.nextCursor).toBeNull();
    expect((await server.request("GET", `/wallets/${w.walletId}/ledger?cursor=garbage`)).status).toBe(400);
  });
});

describe("POST /wallets/:id/reconciliation", () => {
  test("reports a consistent wallet", async () => {
    const w = await createWallet("1000.00");
    await post(wager(w));

    const res = await server.request("POST", `/wallets/${w.walletId}/reconciliation`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      walletId: w.walletId,
      storedBalance: { amount: "975.00", currency: "BRL" },
      calculatedBalance: { amount: "975.00", currency: "BRL" },
      difference: { amount: "0.00", currency: "BRL" },
      consistent: true,
      checkedEntries: 2,
    });
  });
});

test("X-Correlation-Id is propagated and echoed", async () => {
  const res = await server.request("GET", `/wallets/${newId()}`, undefined, { "x-correlation-id": "corr-abc" });
  expect(res.headers.get("x-correlation-id")).toBe("corr-abc");
  expect(res.body.error.correlationId).toBe("corr-abc");
});
