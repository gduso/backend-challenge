import { DomainError } from "../shared/domain-error";
import type { Money } from "../shared/money";

export class InsufficientFundsError extends DomainError {
  readonly code = "INSUFFICIENT_FUNDS";

  constructor(
    readonly walletId: string,
    readonly balance: Money,
    readonly requested: Money,
  ) {
    super(`Wallet ${walletId} has insufficient funds for ${requested.toString()}`);
  }
}

export class InvalidLedgerEntryError extends DomainError {
  readonly code = "INVALID_LEDGER_ENTRY";

  constructor(message: string) {
    super(message);
  }
}

export class InvalidWalletError extends DomainError {
  readonly code = "INVALID_WALLET";

  constructor(message: string) {
    super(message);
  }
}
