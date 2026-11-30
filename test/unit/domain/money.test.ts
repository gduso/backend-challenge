import { describe, expect, test } from "bun:test";
import { Money } from "@/domain/shared/money";
import { CurrencyMismatchError, InvalidMoneyError } from "@/domain/shared/domain-error";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

describe("Money", () => {
  describe("parsing and scale", () => {
    test.each([
      ["25", "25.00"],
      ["25.5", "25.50"],
      ["25.05", "25.05"],
      ["0", "0.00"],
      ["0.01", "0.01"],
      ["1000000000000000000.99", "1000000000000000000.99"],
    ])("normalises %p to fixed scale 2 (%p)", (input, expected) => {
      expect(brl(input).amount).toBe(expected);
    });

    test("serialises as a decimal string, never a number", () => {
      expect(brl("25").toJSON()).toEqual({ amount: "25.00", currency: "BRL" });
      expect(JSON.stringify(brl("0.1"))).toBe('{"amount":"0.10","currency":"BRL"}');
    });

    test("is exact where binary floating point is not (0.1 + 0.2)", () => {
      expect(brl("0.1").add(brl("0.2")).equals(brl("0.3"))).toBe(true);
    });
  });

  describe("invalid input is rejected", () => {
    test.each([
      ["empty string", ""],
      ["NaN", "NaN"],
      ["Infinity", "Infinity"],
      ["scientific notation", "1e3"],
      ["more than two decimals", "10.001"],
      ["negative", "-1.00"],
      ["leading zero", "01.00"],
      ["trailing dot", "1."],
      ["leading dot", ".50"],
      ["whitespace", " 1.00"],
      ["comma separator", "1,00"],
      ["hex", "0x10"],
    ])("%s (%p)", (_label, amount) => {
      expect(() => brl(amount)).toThrow(InvalidMoneyError);
    });

    test("rejects a non-string amount (numbers are not accepted)", () => {
      expect(() => Money.from({ amount: 25 as unknown as string, currency: "BRL" })).toThrow(
        InvalidMoneyError,
      );
    });

    test.each(["brl", "BR", "BRLL", "", "R$"])("rejects invalid currency %p", (currency) => {
      expect(() => Money.from({ amount: "1.00", currency })).toThrow(InvalidMoneyError);
    });
  });

  describe("arithmetic", () => {
    test("add, subtract and negate return new instances", () => {
      const a = brl("100.00");
      const b = brl("80.00");

      expect(a.add(b).amount).toBe("180.00");
      expect(a.subtract(b).amount).toBe("20.00");
      expect(b.subtract(a).amount).toBe("-20.00");
      expect(a.negate().amount).toBe("-100.00");
      expect(a.amount).toBe("100.00"); // unchanged: immutable
    });

    test("predicates", () => {
      expect(Money.zero("BRL").isZero()).toBe(true);
      expect(brl("0.01").isPositive()).toBe(true);
      expect(brl("0.01").negate().isNegative()).toBe(true);
      expect(brl("1.00").isLessThan(brl("1.01"))).toBe(true);
      expect(brl("1.01").isLessThan(brl("1.01"))).toBe(false);
    });

    test("equals compares amount and currency", () => {
      expect(brl("1.00").equals(brl("1"))).toBe(true);
      expect(brl("1.00").equals(Money.from({ amount: "1.00", currency: "USD" }))).toBe(false);
    });

    test("fromSigned accepts persisted negative values and normalises -0", () => {
      expect(Money.fromSigned({ amount: "-5.10", currency: "BRL" }).amount).toBe("-5.10");
      expect(Money.fromSigned({ amount: "-0.00", currency: "BRL" }).isZero()).toBe(true);
    });
  });

  describe("currency conflicts", () => {
    const usd = Money.from({ amount: "1.00", currency: "USD" });

    test.each([
      ["add", () => brl("1.00").add(usd)],
      ["subtract", () => brl("1.00").subtract(usd)],
      ["isLessThan", () => brl("1.00").isLessThan(usd)],
    ])("%s across currencies throws CurrencyMismatchError", (_op, operation) => {
      expect(operation).toThrow(CurrencyMismatchError);
    });
  });
});
