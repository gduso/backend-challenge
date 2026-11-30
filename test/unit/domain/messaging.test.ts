import { describe, expect, test } from "bun:test";
import { Money } from "@/domain/shared/money";
import { Wallet } from "@/domain/wallet/wallet";
import { WagerTransaction, WagerTransactionKind as Kind } from "@/domain/wagering/wager-transaction";
import { processWager } from "@/domain/wagering/wager-processing";
import { eventsForOutcome, WalletBalanceChanged } from "@/domain/events/wagering-events";
import { OutboxMessage } from "@/domain/messaging/outbox-message";
import { InboxMessage } from "@/domain/messaging/inbox-message";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });
const now = new Date("2026-12-01T12:00:00.000Z");
const ctx = { correlationId: "corr-1", causationId: "msg-1", occurredAt: now };
const retryPolicy = { baseDelayMs: 1_000, maxDelayMs: 60_000, maxAttempts: 3 };

function setup(kind: Kind, amount: string, balance = "100.00", reference?: string) {
  const wallet = Wallet.open({
    id: "wallet-1",
    playerId: "player-1",
    initialBalance: brl(balance),
    openingTransactionId: "tx-opening",
    at: now,
  }).wallet;
  const tx = WagerTransaction.create({
    providerId: "provider-a",
    externalTransactionId: "ext-1",
    idempotencyKey: "provider-a:ext-1",
    payloadHash: "h",
    walletId: "wallet-1",
    playerId: "player-1",
    roundId: "round-1",
    gameId: "g",
    kind,
    money: brl(amount),
    referenceExternalTransactionId: reference,
    createdAt: now,
  });
  const { ledgerEntry } = processWager({
    transaction: tx,
    wallet,
    reference: null,
    referenceAlreadyReversed: false,
    now,
    retryPolicy,
  });
  return { tx, wallet, ledgerEntry, events: eventsForOutcome(tx, wallet, ledgerEntry, ctx) };
}

describe("eventsForOutcome", () => {
  test("processed BET → Processed + WalletBalanceChanged", () => {
    const { events } = setup(Kind.Bet, "25.00");
    expect(events.map((e) => e.eventType)).toEqual(["WagerTransactionProcessed", "WalletBalanceChanged"]);
  });

  test("LOSS → Processed only (balance did not change)", () => {
    const { events } = setup(Kind.Loss, "0.00");
    expect(events.map((e) => e.eventType)).toEqual(["WagerTransactionProcessed"]);
  });

  test("rejected BET → Rejected only", () => {
    const { events } = setup(Kind.Bet, "500.00");
    expect(events.map((e) => e.eventType)).toEqual(["WagerTransactionRejected"]);
    expect(events[0]!.toJSON().data).toMatchObject({ failureCode: "INSUFFICIENT_FUNDS" });
  });

  test("missing reference → PendingReference", () => {
    const { events } = setup(Kind.Refund, "10.00", "100.00", "missing");
    expect(events.map((e) => e.eventType)).toEqual(["WagerTransactionPendingReference"]);
  });
});

describe("IntegrationEvent envelope", () => {
  test("serialises to stable JSON with MoneyProps strings and ISO dates", () => {
    const { wallet, ledgerEntry } = setup(Kind.Bet, "25.00");
    const event = WalletBalanceChanged.from(wallet, ledgerEntry!, ctx);
    const json = event.toJSON();

    expect(json).toMatchObject({
      eventType: "WalletBalanceChanged",
      version: 1,
      aggregateId: "wallet-1",
      correlationId: "corr-1",
      causationId: "msg-1",
      occurredAt: "2026-12-01T12:00:00.000Z",
      data: {
        direction: "DEBIT",
        money: { amount: "25.00", currency: "BRL" },
        balanceBefore: { amount: "100.00", currency: "BRL" },
        balanceAfter: { amount: "75.00", currency: "BRL" },
        walletVersion: 2,
      },
    });
    // round-trips through JSON unchanged: no class instances in the payload
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });
});

describe("OutboxMessage", () => {
  const event = () => setup(Kind.Bet, "25.00").events[0]!;

  test("enqueue uses the event id and is immediately due", () => {
    const e = event();
    const msg = OutboxMessage.enqueue(e);

    expect(msg.id).toBe(e.eventId);
    expect(msg.eventType).toBe("WagerTransactionProcessed");
    expect(msg.payload).toEqual(e.toJSON() as unknown as Record<string, unknown>);
    expect(msg.isPending()).toBe(true);
    expect(msg.isDue(now)).toBe(true);
  });

  test("scheduleRetry applies exponential backoff", () => {
    const msg = OutboxMessage.enqueue(event());

    msg.scheduleRetry(now, "boom");
    expect(msg.attempts).toBe(1);
    expect(msg.nextAttemptAt?.getTime()).toBe(now.getTime() + 1_000);
    expect(msg.isDue(now)).toBe(false);

    msg.scheduleRetry(now);
    expect(msg.nextAttemptAt?.getTime()).toBe(now.getTime() + 2_000);
    msg.scheduleRetry(now);
    expect(msg.nextAttemptAt?.getTime()).toBe(now.getTime() + 4_000);
  });

  test("backoff is capped", () => {
    const msg = OutboxMessage.enqueue(event());
    for (let i = 0; i < 30; i++) msg.scheduleRetry(now);
    expect(msg.nextAttemptAt!.getTime() - now.getTime()).toBe(5 * 60_000);
  });

  test("markPublished is idempotent and leaves the message no longer due", () => {
    const msg = OutboxMessage.enqueue(event());
    msg.markPublished(now);
    msg.markPublished(new Date(now.getTime() + 10));

    expect(msg.publishedAt).toEqual(now);
    expect(msg.isPending()).toBe(false);
    expect(msg.isDue(now)).toBe(false);
  });
});

describe("InboxMessage", () => {
  test("receive → not processed; markProcessed is idempotent", () => {
    const msg = InboxMessage.receive({
      messageId: "msg-1",
      consumerName: "wager-transactions",
      payloadHash: "h",
      receivedAt: now,
    });
    expect(msg.isProcessed()).toBe(false);

    msg.markProcessed(now);
    msg.markProcessed(new Date(now.getTime() + 1));
    expect(msg.processedAt).toEqual(now);
    expect(msg.matchesPayload("h")).toBe(true);
    expect(msg.matchesPayload("x")).toBe(false);
  });
});
