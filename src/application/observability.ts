/**
 * Observability ports. The application reports *what happened*; adapters
 * decide how to emit it (pino JSON logs, Prometheus metrics). Log context
 * carries ids only — never full payloads or financial details.
 */
export interface LogContext {
  correlationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
  [key: string]: unknown;
}

export interface Logger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
}

export interface Metrics {
  /** Transactions reaching a status (PROCESSED, REJECTED, PENDING_REFERENCE…), by channel. */
  transactionOutcome(status: string, channel: "http" | "sqs" | "worker", failureCode?: string): void;
  /** Duplicates caught by idempotency key ("idempotency") or inbox ("inbox"). */
  duplicateDetected(kind: "idempotency" | "inbox"): void;
  /** Concurrency conflicts resolved by retry (unique violation, lock timeout, deadlock). */
  lockConflict(kind: string): void;
  /** Retries scheduled (SQS redelivery, outbox publish, reference lookup). */
  retry(kind: "sqs" | "outbox" | "reference"): void;
  /** Messages sent to the DLQ. */
  deadLettered(reason: string): void;
  /** End-to-end processing latency of one submission. */
  processingLatency(channel: "http" | "sqs" | "worker", seconds: number): void;
  /** Age in seconds of the oldest unpublished outbox message (0 when empty). */
  outboxLag(seconds: number): void;
  /** Reconciliation runs, flagging divergence between stored and ledger balance. */
  reconciliation(consistent: boolean): void;
}

export const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export const noopMetrics: Metrics = {
  transactionOutcome: () => {},
  duplicateDetected: () => {},
  lockConflict: () => {},
  retry: () => {},
  deadLettered: () => {},
  processingLatency: () => {},
  outboxLag: () => {},
  reconciliation: () => {},
};
