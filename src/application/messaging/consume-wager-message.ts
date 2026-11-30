import {
  IdempotencyConflictError,
  InboxPayloadConflictError,
  ValidationError,
} from "../errors";
import type { Logger, Metrics } from "../observability";
import { canonicalJson, sha256 } from "../payload-hash";
import { parseSubmitCommand } from "../wagering/submit-command";
import type { SubmitWagerResult, SubmitWagerTransaction } from "../wagering/submit-wager-transaction";

export const WAGER_MESSAGE_TYPE = "WagerTransactionRequested";

/**
 * What the queue adapter must do with a message:
 *   ack          delete it — processed, replayed, or terminally rejected by a business rule
 *   retry        leave it (with backoff) — transient failure; the broker redelivers it and
 *                moves it to the DLQ after maxReceiveCount
 *   dead-letter  move it to the DLQ now — permanent: retrying can never succeed
 */
export type ConsumeDecision =
  | { action: "ack"; result: SubmitWagerResult }
  | { action: "retry"; reason: string }
  | { action: "dead-letter"; reason: string };

export interface ReceivedMessage {
  body: string;
  /** Broker-side id, used only for logging; deduplication uses the envelope messageId. */
  brokerMessageId?: string;
  receiveCount: number;
}

/**
 * Translates a queue message into the SAME use case used by HTTP, and
 * classifies the outcome. Invalid payloads go to the DLQ rather than being
 * acked: a provider cannot see a 400 on a queue, so the message is kept for
 * inspection instead of being silently dropped.
 */
export class ConsumeWagerMessage {
  constructor(
    private readonly submit: SubmitWagerTransaction,
    private readonly consumerName: string,
    private readonly logger: Logger,
    private readonly metrics: Metrics,
  ) {}

  async handle(message: ReceivedMessage): Promise<ConsumeDecision> {
    let envelope: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(message.body);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      envelope = parsed as Record<string, unknown>;
    } catch {
      return this.deadLetter("MALFORMED_JSON", message);
    }

    const messageId = envelope.messageId;
    const data = envelope.data as Record<string, unknown> | undefined;
    if (
      typeof messageId !== "string" ||
      messageId.length === 0 ||
      messageId.length > 200 ||
      envelope.type !== WAGER_MESSAGE_TYPE ||
      data === null ||
      typeof data !== "object"
    ) {
      return this.deadLetter("INVALID_ENVELOPE", message);
    }

    const correlationId = typeof envelope.correlationId === "string" ? envelope.correlationId : messageId;
    const logContext = { correlationId, messageId, receiveCount: message.receiveCount };

    let command;
    try {
      command = parseSubmitCommand(data, data.idempotencyKey);
    } catch (error) {
      if (error instanceof ValidationError) {
        return this.deadLetter("INVALID_PAYLOAD", message, { ...logContext, details: error.details });
      }
      throw error;
    }

    const started = performance.now();
    try {
      const result = await this.submit.execute(command, {
        correlationId,
        inbox: { consumerName: this.consumerName, messageId, payloadHash: sha256(canonicalJson(envelope)) },
      });
      this.metrics.processingLatency("sqs", (performance.now() - started) / 1000);
      if (result.duplicateMessage) this.metrics.duplicateDetected("inbox");
      else if (result.idempotentReplay) this.metrics.duplicateDetected("idempotency");
      else this.metrics.transactionOutcome(result.status, "sqs", result.failureCode);

      this.logger.info("wager message processed", {
        ...logContext,
        transactionId: result.transactionId,
        walletId: command.walletId,
        providerId: command.providerId,
        status: result.status,
        failureCode: result.failureCode,
        duplicate: result.duplicateMessage || result.idempotentReplay,
      });
      return { action: "ack", result };
    } catch (error) {
      if (error instanceof IdempotencyConflictError) {
        return this.deadLetter("IDEMPOTENCY_CONFLICT", message, { ...logContext, providerId: command.providerId });
      }
      if (error instanceof InboxPayloadConflictError) {
        return this.deadLetter("INBOX_PAYLOAD_CONFLICT", message, logContext);
      }
      // Transient infrastructure errors, lost races and unexpected bugs: let the
      // broker redeliver with backoff; maxReceiveCount bounds the attempts.
      this.metrics.retry("sqs");
      this.logger.warn("wager message failed; will be redelivered", {
        ...logContext,
        walletId: command.walletId,
        providerId: command.providerId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return { action: "retry", reason: error instanceof Error ? error.name : "UNKNOWN" };
    }
  }

  private deadLetter(reason: string, message: ReceivedMessage, context: Record<string, unknown> = {}): ConsumeDecision {
    this.metrics.deadLettered(reason);
    this.logger.error("wager message dead-lettered", {
      reason,
      brokerMessageId: message.brokerMessageId,
      receiveCount: message.receiveCount,
      ...context,
    });
    return { action: "dead-letter", reason };
  }
}
