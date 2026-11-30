import { describe, expect, test } from "bun:test";
import { Money } from "@/domain/shared/money";
import { CurrencyMismatchError } from "@/domain/shared/domain-error";
import { Wallet } from "@/domain/wallet/wallet";
import { WalletLedgerEntry } from "@/domain/wallet/wallet-ledger-entry";
import { LedgerDirection } from "@/domain/wallet/ledger-direction";
import {
  InsufficientFundsError,
  InvalidLedgerEntryError,
  InvalidWalletError,
} from "@/domain/wallet/wallet-errors";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });
const at = new Date("2026-12-01T12:00:00.000Z");

function openWallet(initial = "100.00") {
  return Wallet.open({
    id: "wallet-1",
    playerId: "player-1",
    initialBalance: brl(initial),
    openingTransactionId: "tx-opening",
    at,
  });
}

/** Rebuilds the balance from scratch using only ledger entries. */
function ledgerBalance(entries: WalletLedgerEntry[], currency = "BRL"): Money {
  return entries.reduce((sum, e) => sum.add(e.signedAmount()), Money.zero(currency));
}

describe("Wallet", () => {
  describe("open", () => {
    test("starts at version 1 with an OPENING credit entry", () => {
      const { wallet, openingEntry } = openWallet("100.00");

      expect(wallet.version).toBe(1);
      expect(wallet.balance.amount).toBe("100.00");
      expect(wallet.currency).toBe("BRL");
      expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
      expect(openingEntry?.balanceBefore.amount).toBe("0.00");
      expect(openingEntry?.balanceAfter.amount).toBe("100.00");
      expect(openingEntry?.transactionId).toBe("tx-opening");
    });

    test("zero initial balance produces no ledger entry", () => {
      const { wallet, openingEntry } = Wallet.open({
        id: "w",
        playerId: "p",
        initialBalance: Money.zero("BRL"),
        at,
      });
      expect(wallet.balance.isZero()).toBe(true);
      expect(openingEntry).toBeUndefined();
    });

    test("positive initial balance requires an OPENING transaction id", () => {
      expect(() =>
        Wallet.open({ id: "w", playerId: "p", initialBalance: brl("1.00"), at }),
      ).toThrow(InvalidWalletError);
    });
  });

  describe("debit and credit", () => {
    test("debit lowers the balance, bumps version and returns a DEBIT entry", () => {
      const { wallet } = openWallet("100.00");
      const entry = wallet.debit(brl("25.00"), "tx-bet", at);

      expect(wallet.balance.amount).toBe("75.00");
      expect(wallet.version).toBe(2);
      expect(entry.direction).toBe(LedgerDirection.Debit);
      expect(entry.balanceBefore.amount).toBe("100.00");
      expect(entry.balanceAfter.amount).toBe("75.00");
    });

    test("credit raises the balance and bumps version", () => {
      const { wallet } = openWallet("100.00");
      const entry = wallet.credit(brl("50.00"), "tx-win", at);

      expect(wallet.balance.amount).toBe("150.00");
      expect(wallet.version).toBe(2);
      expect(entry.direction).toBe(LedgerDirection.Credit);
    });

    test("debiting the exact balance reaches zero", () => {
      const { wallet } = openWallet("80.00");
      wallet.debit(brl("80.00"), "tx", at);
      expect(wallet.balance.isZero()).toBe(true);
    });

    test("insufficient funds: throws and leaves state untouched", () => {
      const { wallet } = openWallet("100.00");
      wallet.debit(brl("80.00"), "tx-1", at);

      expect(() => wallet.debit(brl("80.00"), "tx-2", at)).toThrow(InsufficientFundsError);
      expect(wallet.balance.amount).toBe("20.00");
      expect(wallet.version).toBe(2);
    });

    test("zero amount is rejected and does not bump version", () => {
      const { wallet } = openWallet("100.00");
      expect(() => wallet.credit(Money.zero("BRL"), "tx", at)).toThrow(InvalidLedgerEntryError);
      expect(wallet.version).toBe(1);
    });

    test("operation currency must match the wallet currency", () => {
      const { wallet } = openWallet("100.00");
      const usd = Money.from({ amount: "1.00", currency: "USD" });

      expect(() => wallet.debit(usd, "tx", at)).toThrow(CurrencyMismatchError);
      expect(() => wallet.credit(usd, "tx", at)).toThrow(CurrencyMismatchError);
      expect(wallet.version).toBe(1);
    });
  });

  test("invariant: balance always equals the balance rebuilt from the ledger", () => {
    const { wallet, openingEntry } = openWallet("100.00");
    const entries = [openingEntry!];

    entries.push(wallet.debit(brl("30.00"), "t1", at));
    entries.push(wallet.credit(brl("45.50"), "t2", at));
    entries.push(wallet.debit(brl("0.50"), "t3", at));
    entries.push(wallet.move(LedgerDirection.Credit, brl("30.00"), "t4", at));

    expect(wallet.balance.equals(ledgerBalance(entries))).toBe(true);
    expect(wallet.balance.amount).toBe("145.00");
    expect(wallet.version).toBe(5);
  });
});

describe("WalletLedgerEntry", () => {
  const base = {
    walletId: "w",
    transactionId: "t",
    direction: LedgerDirection.Debit,
    money: brl("10.00"),
    balanceBefore: brl("50.00"),
    balanceAfter: brl("40.00"),
    createdAt: at,
  };

  test("accepts balanced arithmetic", () => {
    expect(WalletLedgerEntry.create(base).isBalanced()).toBe(true);
  });

  test("rejects unbalanced arithmetic", () => {
    expect(() => WalletLedgerEntry.create({ ...base, balanceAfter: brl("41.00") })).toThrow(
      InvalidLedgerEntryError,
    );
  });

  test("rejects a negative resulting balance", () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base,
        balanceBefore: brl("5.00"),
        balanceAfter: Money.fromSigned({ amount: "-5.00", currency: "BRL" }),
      }),
    ).toThrow(InvalidLedgerEntryError);
  });

  test("is structurally immutable", () => {
    const entry = WalletLedgerEntry.create(base);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as unknown as { direction: string }).direction = "CREDIT";
    }).toThrow();
  });
});
