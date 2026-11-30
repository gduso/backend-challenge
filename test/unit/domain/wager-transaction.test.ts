import { describe, expect, test } from "bun:test";
import { Money } from "@/domain/shared/money";
import { Wallet } from "@/domain/wallet/wallet";
import { LedgerDirection } from "@/domain/wallet/ledger-direction";
import { FailureCode } from "@/domain/wagering/failure-code";
import {
  WagerTransaction,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
  type CreateWagerTransactionProps,
} from "@/domain/wagering/wager-transaction";
import {
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
} from "@/domain/wagering/wager-transaction-errors";
import { processWager, type ProcessWagerInput } from "@/domain/wagering/wager-processing";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });
const usd = (amount: string) => Money.from({ amount, currency: "USD" });
const now = new Date("2026-12-01T12:00:00.000Z");
const retryPolicy = { baseDelayMs: 1_000, maxDelayMs: 60_000, maxAttempts: 3 };

let seq = 0;
function tx(kind: Kind, amount: string, overrides: Partial<CreateWagerTransactionProps> = {}) {
  seq += 1;
  return WagerTransaction.create({
    providerId: "provider-a",
    externalTransactionId: `ext-${seq}`,
    idempotencyKey: `provider-a:ext-${seq}`,
    payloadHash: `hash-${seq}`,
    walletId: "wallet-1",
    playerId: "player-1",
    roundId: "round-1",
    gameId: "fortune-chimp",
    kind,
    money: brl(amount),
    createdAt: now,
    ...overrides,
  });
}

function wallet(balance = "100.00") {
  return Wallet.open({
    id: "wallet-1",
    playerId: "player-1",
    initialBalance: brl(balance),
    openingTransactionId: "tx-opening",
    at: now,
  }).wallet;
}

function run(input: Partial<ProcessWagerInput> & Pick<ProcessWagerInput, "transaction">) {
  return processWager({
    wallet: wallet(),
    reference: null,
    referenceAlreadyReversed: false,
    now,
    retryPolicy,
    ...input,
  });
}

/** A processed BET of `amount` against `w`, ready to be referenced. */
function processedBet(w: Wallet, amount = "30.00") {
  const bet = tx(Kind.Bet, amount);
  processWager({ transaction: bet, wallet: w, reference: null, referenceAlreadyReversed: false, now, retryPolicy });
  return bet;
}

describe("WagerTransaction.create", () => {
  test("is born PENDING", () => {
    expect(tx(Kind.Bet, "10.00").status).toBe(Status.Pending);
  });

  test("OPENING cannot be submitted externally", () => {
    expect(() => tx(Kind.Opening, "10.00")).toThrow(InvalidWagerTransactionError);
  });

  test.each([Kind.Refund, Kind.Rollback])("%s requires a reference", (kind) => {
    expect(() => tx(kind, "10.00")).toThrow(InvalidWagerTransactionError);
  });

  test("BET cannot reference another transaction", () => {
    expect(() => tx(Kind.Bet, "10.00", { referenceExternalTransactionId: "x" })).toThrow(
      InvalidWagerTransactionError,
    );
  });

  test("zero amount is only allowed for LOSS", () => {
    expect(() => tx(Kind.Bet, "0.00")).toThrow(InvalidWagerTransactionError);
    expect(tx(Kind.Loss, "0.00").status).toBe(Status.Pending);
  });

  test("createOpening is internal and born PROCESSED", () => {
    const opening = WagerTransaction.createOpening({
      walletId: "w",
      playerId: "p",
      money: brl("10.00"),
      at: now,
    });
    expect(opening.kind).toBe(Kind.Opening);
    expect(opening.status).toBe(Status.Processed);
  });

  test("matchesPayload compares the canonical payload hash", () => {
    const t = tx(Kind.Bet, "10.00", { payloadHash: "abc" });
    expect(t.matchesPayload("abc")).toBe(true);
    expect(t.matchesPayload("abd")).toBe(false);
  });
});

describe("state transitions", () => {
  test.each([
    ["processed", (t: WagerTransaction) => t.markProcessed(undefined, now, brl("1.00"))],
    ["rejected", (t: WagerTransaction) => t.reject(FailureCode.InsufficientFunds, now)],
    ["failed", (t: WagerTransaction) => t.fail(FailureCode.ProcessingFailed, now)],
  ])("a %s transaction is terminal and cannot transition again", (_label, toTerminal) => {
    const t = tx(Kind.Bet, "10.00");
    toTerminal(t);

    expect(t.isTerminal()).toBe(true);
    expect(() => t.markProcessed(undefined, now, brl("1.00"))).toThrow(InvalidTransactionStateError);
    expect(() => t.markPendingReference(now)).toThrow(InvalidTransactionStateError);
    expect(() => t.reject(FailureCode.InsufficientFunds, now)).toThrow(InvalidTransactionStateError);
    expect(() => t.fail(FailureCode.ProcessingFailed, now)).toThrow(InvalidTransactionStateError);
  });

  test("PENDING_REFERENCE can be retried and later processed", () => {
    const t = tx(Kind.Refund, "10.00", { referenceExternalTransactionId: "bet" });
    t.markPendingReference(now);
    t.markPendingReference(now);
    expect(t.status).toBe(Status.PendingReference);
    expect(t.referenceAttempts).toBe(2);

    t.markProcessed("ref-id", now, brl("1.00"));
    expect(t.status).toBe(Status.Processed);
  });

  test("processing a terminal transaction is a programming error", () => {
    const t = tx(Kind.Bet, "10.00");
    run({ transaction: t });
    expect(() => run({ transaction: t })).toThrow(InvalidTransactionStateError);
  });
});

describe("business rules", () => {
  describe("BET", () => {
    test("debits the wallet and produces one DEBIT entry", () => {
      const w = wallet("100.00");
      const bet = tx(Kind.Bet, "25.00");
      const { ledgerEntry } = run({ transaction: bet, wallet: w });

      expect(bet.status).toBe(Status.Processed);
      expect(bet.resultingBalance?.amount).toBe("75.00");
      expect(ledgerEntry?.direction).toBe(LedgerDirection.Debit);
      expect(w.balance.amount).toBe("75.00");
    });

    test("insufficient funds is rejected with INSUFFICIENT_FUNDS and no entry", () => {
      const w = wallet("20.00");
      const bet = tx(Kind.Bet, "80.00");
      const { ledgerEntry } = run({ transaction: bet, wallet: w });

      expect(bet.status).toBe(Status.Rejected);
      expect(bet.failureCode).toBe(FailureCode.InsufficientFunds);
      expect(bet.resultingBalance?.amount).toBe("20.00");
      expect(ledgerEntry).toBeUndefined();
      expect(w.version).toBe(1);
    });

    test("scenario §8: 100.00 and two bets of 80.00 → one processed, one rejected, 20.00 left", () => {
      const w = wallet("100.00");
      const first = tx(Kind.Bet, "80.00");
      const second = tx(Kind.Bet, "80.00");

      const entries = [run({ transaction: first, wallet: w }), run({ transaction: second, wallet: w })]
        .map((r) => r.ledgerEntry)
        .filter(Boolean);

      expect(first.status).toBe(Status.Processed);
      expect(second.status).toBe(Status.Rejected);
      expect(second.failureCode).toBe(FailureCode.InsufficientFunds);
      expect(w.balance.amount).toBe("20.00");
      expect(entries).toHaveLength(1);
    });
  });

  describe("WIN", () => {
    test("credits the wallet without a reference", () => {
      const w = wallet("100.00");
      const win = tx(Kind.Win, "50.00");
      const { ledgerEntry } = run({ transaction: win, wallet: w });

      expect(win.status).toBe(Status.Processed);
      expect(ledgerEntry?.direction).toBe(LedgerDirection.Credit);
      expect(w.balance.amount).toBe("150.00");
    });

    test("may reference the BET of the same round", () => {
      const w = wallet("100.00");
      const bet = processedBet(w);
      const win = tx(Kind.Win, "60.00", { referenceExternalTransactionId: bet.externalTransactionId });
      run({ transaction: win, wallet: w, reference: bet });

      expect(win.status).toBe(Status.Processed);
      expect(win.referenceTransactionId).toBe(bet.id);
    });
  });

  describe("LOSS", () => {
    test("records the outcome without moving the balance or producing an entry", () => {
      const w = wallet("100.00");
      const loss = tx(Kind.Loss, "0.00");
      const { ledgerEntry } = run({ transaction: loss, wallet: w });

      expect(loss.status).toBe(Status.Processed);
      expect(loss.affectsBalance()).toBe(false);
      expect(ledgerEntry).toBeUndefined();
      expect(w.balance.amount).toBe("100.00");
      expect(w.version).toBe(1);
    });
  });

  describe("REFUND", () => {
    test("credits back a processed BET", () => {
      const w = wallet("100.00");
      const bet = processedBet(w, "30.00");
      const refund = tx(Kind.Refund, "30.00", { referenceExternalTransactionId: bet.externalTransactionId });
      const { ledgerEntry } = run({ transaction: refund, wallet: w, reference: bet });

      expect(refund.status).toBe(Status.Processed);
      expect(ledgerEntry?.direction).toBe(LedgerDirection.Credit);
      expect(w.balance.amount).toBe("100.00");
    });

    test("only references a BET", () => {
      const w = wallet("100.00");
      const win = tx(Kind.Win, "30.00");
      run({ transaction: win, wallet: w });
      const refund = tx(Kind.Refund, "30.00", { referenceExternalTransactionId: win.externalTransactionId });
      run({ transaction: refund, wallet: w, reference: win });

      expect(refund.failureCode).toBe(FailureCode.InvalidReferenceKind);
    });

    test("amount must equal the referenced amount", () => {
      const w = wallet("100.00");
      const bet = processedBet(w, "30.00");
      const refund = tx(Kind.Refund, "10.00", { referenceExternalTransactionId: bet.externalTransactionId });
      run({ transaction: refund, wallet: w, reference: bet });

      expect(refund.failureCode).toBe(FailureCode.ReversalAmountMismatch);
    });

    test("cannot reverse the same reference twice", () => {
      const w = wallet("100.00");
      const bet = processedBet(w, "30.00");
      const refund = tx(Kind.Refund, "30.00", { referenceExternalTransactionId: bet.externalTransactionId });
      run({ transaction: refund, wallet: w, reference: bet, referenceAlreadyReversed: true });

      expect(refund.failureCode).toBe(FailureCode.ReferenceAlreadyReversed);
      expect(w.balance.amount).toBe("70.00");
    });

    test("cannot reverse a rejected BET", () => {
      const w = wallet("10.00");
      const bet = tx(Kind.Bet, "30.00");
      run({ transaction: bet, wallet: w });
      const refund = tx(Kind.Refund, "30.00", { referenceExternalTransactionId: bet.externalTransactionId });
      run({ transaction: refund, wallet: w, reference: bet });

      expect(refund.failureCode).toBe(FailureCode.ReferenceNotProcessed);
    });

    test.each<[string, Partial<CreateWagerTransactionProps>]>([
      ["player", { playerId: "player-2" }],
      ["round", { roundId: "round-2" }],
      ["wallet", { walletId: "wallet-2" }],
      ["provider", { providerId: "provider-b" }],
    ])("reference from another %s is a mismatch", (_label, override) => {
      const w = wallet("100.00");
      const bet = processedBet(w, "30.00");
      const refund = tx(Kind.Refund, "30.00", {
        referenceExternalTransactionId: bet.externalTransactionId,
        ...override,
      });
      // the refund's own wallet: same balance, but owned/identified as in the override
      const own = Wallet.rehydrate({
        ...snapshot(w),
        id: refund.walletId,
        playerId: refund.playerId,
      });
      run({ transaction: refund, wallet: own, reference: bet });

      expect(refund.failureCode).toBe(FailureCode.ReferenceMismatch);
    });
  });

  describe("ROLLBACK", () => {
    test("of a BET credits it back", () => {
      const w = wallet("100.00");
      const bet = processedBet(w, "30.00");
      const rollback = tx(Kind.Rollback, "30.00", { referenceExternalTransactionId: bet.externalTransactionId });
      const { ledgerEntry } = run({ transaction: rollback, wallet: w, reference: bet });

      expect(ledgerEntry?.direction).toBe(LedgerDirection.Credit);
      expect(w.balance.amount).toBe("100.00");
    });

    test("of a WIN debits it back", () => {
      const w = wallet("100.00");
      const win = tx(Kind.Win, "50.00");
      run({ transaction: win, wallet: w });
      const rollback = tx(Kind.Rollback, "50.00", { referenceExternalTransactionId: win.externalTransactionId });
      const { ledgerEntry } = run({ transaction: rollback, wallet: w, reference: win });

      expect(ledgerEntry?.direction).toBe(LedgerDirection.Debit);
      expect(w.balance.amount).toBe("100.00");
    });

    test("of a REFUND debits it back", () => {
      const w = wallet("100.00");
      const bet = processedBet(w, "30.00");
      const refund = tx(Kind.Refund, "30.00", { referenceExternalTransactionId: bet.externalTransactionId });
      run({ transaction: refund, wallet: w, reference: bet });
      const rollback = tx(Kind.Rollback, "30.00", { referenceExternalTransactionId: refund.externalTransactionId });
      run({ transaction: rollback, wallet: w, reference: refund });

      expect(rollback.status).toBe(Status.Processed);
      expect(w.balance.amount).toBe("70.00");
    });

    test("cannot reference a LOSS", () => {
      const w = wallet("100.00");
      const loss = tx(Kind.Loss, "0.00");
      run({ transaction: loss, wallet: w });
      const rollback = tx(Kind.Rollback, "0.01", { referenceExternalTransactionId: loss.externalTransactionId });
      run({ transaction: rollback, wallet: w, reference: loss });

      expect(rollback.failureCode).toBe(FailureCode.InvalidReferenceKind);
    });

    test("that would make the balance negative is rejected with a distinct code", () => {
      const w = wallet("0.00");
      const win = tx(Kind.Win, "50.00");
      run({ transaction: win, wallet: w });
      run({ transaction: tx(Kind.Bet, "40.00"), wallet: w }); // player spent the win
      const rollback = tx(Kind.Rollback, "50.00", { referenceExternalTransactionId: win.externalTransactionId });
      const { ledgerEntry } = run({ transaction: rollback, wallet: w, reference: win });

      expect(rollback.status).toBe(Status.Rejected);
      expect(rollback.failureCode).toBe(FailureCode.ReversalInsufficientFunds);
      expect(rollback.failureCode).not.toBe(FailureCode.InsufficientFunds);
      expect(ledgerEntry).toBeUndefined();
      expect(w.balance.amount).toBe("10.00");
    });
  });

  describe("out-of-order references", () => {
    test("missing reference → PENDING_REFERENCE with exponential backoff", () => {
      const w = wallet("100.00");
      const refund = tx(Kind.Refund, "30.00", { referenceExternalTransactionId: "not-yet" });

      run({ transaction: refund, wallet: w, reference: null });
      expect(refund.status).toBe(Status.PendingReference);
      expect(refund.nextReferenceAttemptAt?.getTime()).toBe(now.getTime() + 1_000);

      run({ transaction: refund, wallet: w, reference: null });
      expect(refund.nextReferenceAttemptAt?.getTime()).toBe(now.getTime() + 2_000);
      expect(w.version).toBe(1);
    });

    test("reference arriving later is applied normally", () => {
      const w = wallet("100.00");
      const refund = tx(Kind.Refund, "30.00", { referenceExternalTransactionId: "bet-late" });
      run({ transaction: refund, wallet: w, reference: null });

      const bet = tx(Kind.Bet, "30.00", { externalTransactionId: "bet-late" });
      run({ transaction: bet, wallet: w });
      run({ transaction: refund, wallet: w, reference: bet });

      expect(refund.status).toBe(Status.Processed);
      expect(w.balance.amount).toBe("100.00");
    });

    test("exhausted retry budget → REJECTED with REFERENCE_NOT_FOUND", () => {
      const w = wallet("100.00");
      const rollback = tx(Kind.Rollback, "30.00", { referenceExternalTransactionId: "never" });
      for (let i = 0; i < retryPolicy.maxAttempts; i++) {
        run({ transaction: rollback, wallet: w, reference: null });
      }
      expect(rollback.status).toBe(Status.PendingReference);

      run({ transaction: rollback, wallet: w, reference: null });
      expect(rollback.status).toBe(Status.Rejected);
      expect(rollback.failureCode).toBe(FailureCode.ReferenceNotFound);
    });
  });

  describe("wallet checks", () => {
    test("unknown wallet → WALLET_NOT_FOUND", () => {
      const bet = tx(Kind.Bet, "10.00");
      run({ transaction: bet, wallet: null });
      expect(bet.failureCode).toBe(FailureCode.WalletNotFound);
    });

    test("player that does not own the wallet → WALLET_PLAYER_MISMATCH", () => {
      const bet = tx(Kind.Bet, "10.00", { playerId: "intruder" });
      run({ transaction: bet });
      expect(bet.failureCode).toBe(FailureCode.WalletPlayerMismatch);
    });

    test("operation currency differs from wallet → CURRENCY_MISMATCH", () => {
      const bet = tx(Kind.Bet, "10.00", { money: usd("10.00") });
      const w = wallet("100.00");
      run({ transaction: bet, wallet: w });

      expect(bet.failureCode).toBe(FailureCode.CurrencyMismatch);
      expect(w.balance.amount).toBe("100.00");
    });
  });
});

function snapshot(w: Wallet) {
  return {
    id: w.id,
    playerId: w.playerId,
    currency: w.currency,
    balance: w.balance,
    version: w.version,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}
