import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Writable } from "node:stream";
import { newId } from "@/domain/shared/id";
import { PinoLogger } from "@/infrastructure/observability/pino-logger";
import { PrometheusMetrics } from "@/infrastructure/observability/prometheus-metrics";
import { resetTestDatabase } from "../support/database";
import { startTestServer, testConfig, type TestServer } from "../support/http";

const lines: Record<string, unknown>[] = [];
const sink = new Writable({
  write(chunk, _enc, done) {
    for (const line of chunk.toString().split("\n").filter(Boolean)) lines.push(JSON.parse(line));
    done();
  },
});

let server: TestServer;

beforeAll(async () => {
  await resetTestDatabase();
  server = await startTestServer({
    logger: new PinoLogger({ level: "debug", instanceId: "obs-test", destination: sink }),
    metrics: new PrometheusMetrics("obs-test"),
  });
});

afterAll(async () => {
  await server.close();
});

async function walletAndBet(amount: string, correlationId: string) {
  const playerId = newId();
  const { body: wallet } = await server.request("POST", "/wallets", { playerId, initialBalance: { amount: "50.00", currency: "BRL" } });
  const ext = `tx-${newId()}`;
  const payload = {
    providerId: "provider-a",
    externalTransactionId: ext,
    playerId,
    walletId: wallet.id,
    roundId: "r",
    gameId: "g",
    kind: "BET",
    money: { amount, currency: "BRL" },
  };
  const headers = { "idempotency-key": `provider-a:${ext}`, "x-correlation-id": correlationId };
  return { wallet, payload, headers };
}

describe("structured logs", () => {
  test("are JSON with correlationId, transactionId, walletId and providerId — and no amounts", async () => {
    const { wallet, payload, headers } = await walletAndBet("12.34", "corr-log-1");
    const { body } = await server.request("POST", "/wagering/transactions", payload, headers);

    const line = lines.find((l) => l.correlationId === "corr-log-1" && l.msg === "wager transaction submitted");
    expect(line).toMatchObject({
      level: "info",
      service: "wagering-processor",
      instanceId: "obs-test",
      correlationId: "corr-log-1",
      transactionId: body.transactionId,
      walletId: wallet.id,
      providerId: "provider-a",
      status: "PROCESSED",
    });
    const serialised = JSON.stringify(lines);
    expect(serialised).not.toContain("12.34");
    expect(serialised).not.toContain("37.66"); // resulting balance
  });

  test("sensitive fields passed by mistake are redacted", () => {
    const captured: Record<string, unknown>[] = [];
    const out = new Writable({
      write(chunk, _e, done) {
        captured.push(JSON.parse(chunk.toString()));
        done();
      },
    });
    new PinoLogger({ level: "info", instanceId: "x", destination: out }).info("oops", {
      transactionId: "t1",
      money: { amount: "99.99", currency: "BRL" },
      payload: { secret: true },
    } as never);
    expect(captured[0]).toMatchObject({ transactionId: "t1", money: "[REDACTED]", payload: "[REDACTED]" });
  });
});

describe("metrics", () => {
  test("/metrics exposes status, duplicate and latency series", async () => {
    const { payload, headers } = await walletAndBet("10.00", "corr-metrics");
    await server.request("POST", "/wagering/transactions", payload, headers);
    await server.request("POST", "/wagering/transactions", payload, headers); // replay → duplicate
    const rejected = await walletAndBet("999.00", "corr-metrics-2");
    await server.request("POST", "/wagering/transactions", rejected.payload, rejected.headers);

    const res = await fetch(`${server.url}/metrics`);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toMatch(/wagering_transactions_total\{[^}]*status="PROCESSED"[^}]*channel="http"[^}]*\} [1-9]/);
    expect(text).toMatch(/wagering_transactions_total\{[^}]*status="REJECTED"[^}]*failure_code="INSUFFICIENT_FUNDS"/);
    expect(text).toMatch(/wagering_duplicates_detected_total\{[^}]*kind="idempotency"[^}]*\} 1/);
    expect(text).toContain("wagering_processing_duration_seconds_bucket");
    expect(text).toContain("wagering_outbox_lag_seconds");
    expect(text).toContain("wagering_dlq_messages_total");
  });
});

describe("health", () => {
  test("live is always 200 and needs no auth", async () => {
    const res = await server.request("GET", "/health/live");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  test("ready is 200 when PostgreSQL and SQS answer", async () => {
    const res = await server.request("GET", "/health/ready");
    expect(res.status).toBe(200);
    expect(res.body.checks).toMatchObject({ database: { status: "up" }, sqs: { status: "up" } });
  });

  test("ready is 503 when SQS is unreachable", async () => {
    const config = testConfig();
    const broken = await startTestServer({
      config: { ...config, sqs: { ...config.sqs, endpoint: "http://127.0.0.1:1" } },
    });
    try {
      const res = await broken.request("GET", "/health/ready");
      expect(res.status).toBe(503);
      expect(res.body.checks).toMatchObject({ database: { status: "up" }, sqs: { status: "down" } });
    } finally {
      await broken.close();
    }
  });
});
