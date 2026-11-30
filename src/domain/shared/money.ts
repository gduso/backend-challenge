import { CurrencyMismatchError, InvalidMoneyError } from "./domain-error";

/** Wire/persistence representation. `amount` is always a decimal string with scale 2. */
export interface MoneyProps {
  amount: string;
  currency: string;
}

const SCALE = 2;
const MINOR_UNITS_PER_MAJOR = 10n ** BigInt(SCALE);

/** Non-negative, no leading zeros, no exponent, at most two decimal places. */
const INPUT_AMOUNT = /^(0|[1-9]\d*)(\.\d{1,2})?$/;
/** Same as above but allows a leading minus sign (persisted/internal values). */
const SIGNED_AMOUNT = /^-?(0|[1-9]\d*)(\.\d{1,2})?$/;
const ISO_4217 = /^[A-Z]{3}$/;

/**
 * Immutable monetary value.
 *
 * Stored internally as an integer number of minor units (`bigint`), so all
 * arithmetic is exact. `number` is never used to carry an amount.
 */
export class Money {
  private constructor(
    private readonly minor: bigint,
    public readonly currency: string,
  ) {}

  /**
   * Parses an input contract value. Rejects negatives, NaN, Infinity,
   * scientific notation, empty strings and more than two decimal places.
   */
  static from(props: MoneyProps): Money {
    return Money.parse(props, INPUT_AMOUNT);
  }

  /**
   * Parses a value that may legitimately be negative (e.g. an internal
   * difference). Never used for external input.
   */
  static fromSigned(props: MoneyProps): Money {
    return Money.parse(props, SIGNED_AMOUNT);
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.assertCurrency(currency));
  }

  /** Builds from an exact count of minor units (e.g. cents). */
  static fromMinorUnits(minor: bigint, currency: string): Money {
    return new Money(minor, Money.assertCurrency(currency));
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minor + other.minor, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minor - other.minor, this.currency);
  }

  negate(): Money {
    return new Money(-this.minor, this.currency);
  }

  isZero(): boolean {
    return this.minor === 0n;
  }

  isPositive(): boolean {
    return this.minor > 0n;
  }

  isNegative(): boolean {
    return this.minor < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minor < other.minor;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.minor === other.minor;
  }

  get minorUnits(): bigint {
    return this.minor;
  }

  /** Decimal string with fixed scale 2, e.g. "25.00", "-0.50". */
  get amount(): string {
    const negative = this.minor < 0n;
    const abs = negative ? -this.minor : this.minor;
    const major = abs / MINOR_UNITS_PER_MAJOR;
    const fraction = (abs % MINOR_UNITS_PER_MAJOR).toString().padStart(SCALE, "0");
    return `${negative ? "-" : ""}${major}.${fraction}`;
  }

  toJSON(): MoneyProps {
    return { amount: this.amount, currency: this.currency };
  }

  toString(): string {
    return `${this.amount} ${this.currency}`;
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static parse(props: MoneyProps, pattern: RegExp): Money {
    if (props === null || typeof props !== "object") {
      throw new InvalidMoneyError("Money must be an object with amount and currency");
    }
    const { amount, currency } = props;
    if (typeof amount !== "string") {
      throw new InvalidMoneyError("amount must be a decimal string");
    }
    if (!pattern.test(amount)) {
      throw new InvalidMoneyError(`Invalid amount "${amount}"`);
    }

    const negative = amount.startsWith("-");
    const unsigned = negative ? amount.slice(1) : amount;
    const [major = "0", fraction = ""] = unsigned.split(".");
    const minorAbs =
      BigInt(major) * MINOR_UNITS_PER_MAJOR + BigInt(fraction.padEnd(SCALE, "0"));
    // "-0.00" normalises to zero
    const minor = negative ? -minorAbs : minorAbs;

    return new Money(minor === 0n ? 0n : minor, Money.assertCurrency(currency));
  }

  private static assertCurrency(currency: unknown): string {
    if (typeof currency !== "string" || !ISO_4217.test(currency)) {
      throw new InvalidMoneyError(`Invalid ISO-4217 currency "${String(currency)}"`);
    }
    return currency;
  }
}
