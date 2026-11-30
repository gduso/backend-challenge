import { DomainError } from "../shared/domain-error";
import type { WagerTransactionStatus } from "./wager-transaction";

/**
 * Attempted transition out of a terminal state. This is a programming error,
 * not a business path — callers must check `isTerminal()` first.
 */
export class InvalidTransactionStateError extends DomainError {
  readonly code = "INVALID_TRANSACTION_STATE";

  constructor(
    readonly transactionId: string,
    readonly from: WagerTransactionStatus,
    readonly attempted: string,
  ) {
    super(`Transaction ${transactionId} cannot ${attempted} from status ${from}`);
  }
}

/** The request itself is malformed for its kind (validation error, HTTP 4xx). */
export class InvalidWagerTransactionError extends DomainError {
  readonly code = "INVALID_WAGER_TRANSACTION";

  constructor(message: string) {
    super(message);
  }
}
