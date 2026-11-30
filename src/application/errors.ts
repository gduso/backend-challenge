/**
 * Application-level errors. Each maps to exactly one HTTP status and one SQS
 * handling strategy, so callers can decide whether to retry without parsing
 * messages:
 *
 *   ValidationError              400  ack (terminal; resending won't help)
 *   NotFoundError                404  —
 *   IdempotencyConflictError     409  ack (terminal; a producer bug)
 *   WalletAlreadyExistsError     409  —
 *   TransientInfrastructureError 503  retry with backoff (redelivery)
 *   InboxPayloadConflictError    —    DLQ (permanent; same messageId, different body)
 */
export abstract class ApplicationError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends ApplicationError {
  readonly code = "VALIDATION_ERROR";

  constructor(
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
  }
}

export class NotFoundError extends ApplicationError {
  readonly code = "NOT_FOUND";

  constructor(resource: string, id: string) {
    super(`${resource} ${id} not found`);
  }
}

export class IdempotencyConflictError extends ApplicationError {
  readonly code = "IDEMPOTENCY_CONFLICT";

  constructor(
    readonly idempotencyKey: string,
    readonly existingTransactionId: string,
    reason: string,
  ) {
    super(`Idempotency conflict for key "${idempotencyKey}": ${reason}`);
  }
}

export class WalletAlreadyExistsError extends ApplicationError {
  readonly code = "WALLET_ALREADY_EXISTS";

  constructor(playerId: string, currency: string) {
    super(`Player ${playerId} already has a ${currency} wallet`);
  }
}

export class InboxPayloadConflictError extends ApplicationError {
  readonly code = "INBOX_PAYLOAD_CONFLICT";

  constructor(messageId: string) {
    super(`Message ${messageId} was already consumed with a different payload`);
  }
}

/** Database/broker temporarily unavailable, deadlock, lock timeout… Safe to retry. */
export class TransientInfrastructureError extends ApplicationError {
  readonly code = "TRANSIENT_INFRASTRUCTURE_ERROR";

  constructor(message: string, override readonly cause?: unknown) {
    super(message);
  }
}

/**
 * A unique constraint fired because a concurrent writer committed first.
 * Raised by the persistence adapter; use cases retry once, then fall into
 * the idempotent-replay path.
 */
export class ConcurrentWriteError extends ApplicationError {
  readonly code = "CONCURRENT_WRITE";

  constructor(readonly constraint: string | undefined) {
    super(`Concurrent write violated ${constraint ?? "a unique constraint"}`);
  }
}
