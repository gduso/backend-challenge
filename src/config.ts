import type { ReferenceRetryPolicy } from "@/domain/wagering/wager-processing";
import type { BackoffPolicy } from "@/domain/shared/backoff";

export interface AppConfig {
  port: number;
  instanceId: string;
  databaseUrl: string;
  databasePoolMax: number;
  logLevel: string;

  sqs: {
    region: string;
    endpoint?: string;
    queueName: string;
    dlqName: string;
    /** Name of the queue integration events are published to. */
    eventsQueueName: string;
    consumerName: string;
    /** Receives before an unrecoverable message is moved to the DLQ. Must match the RedrivePolicy. */
    maxReceiveCount: number;
    /**
     * Backoff for transient failures, applied by extending the message
     * visibility: base * 2^(receiveCount-1), capped. With 5s base and 5
     * receives a message survives ~75s of outage before reaching the DLQ,
     * where it is kept for replay rather than lost.
     */
    retryBaseSeconds: number;
    retryMaxSeconds: number;
    visibilityTimeoutSeconds: number;
    waitTimeSeconds: number;
    batchSize: number;
    enabled: boolean;
  };

  outbox: { enabled: boolean; pollIntervalMs: number; batchSize: number; backoff: BackoffPolicy };

  /**
   * PENDING_REFERENCE retries: 1s, 2s, 4s … capped at 60s, 10 attempts
   * (~5 minutes in total). Providers normally deliver the referenced
   * operation within seconds; beyond a few minutes it is far more likely to
   * be lost than late, and holding the dependent open longer only delays a
   * definitive answer (REJECTED / REFERENCE_NOT_FOUND).
   */
  referenceRetry: ReferenceRetryPolicy;
  referenceWorker: { enabled: boolean; pollIntervalMs: number; batchSize: number };
}

const int = (value: string | undefined, fallback: number) => {
  const parsed = value === undefined ? NaN : Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const bool = (value: string | undefined, fallback: boolean) =>
  value === undefined ? fallback : ["1", "true", "yes"].includes(value.toLowerCase());

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  return {
    port: int(env.PORT, 3000),
    instanceId: env.INSTANCE_ID ?? `instance-${process.pid}`,
    databaseUrl: env.DATABASE_URL ?? "postgres://wagering:wagering@localhost:5432/wagering",
    databasePoolMax: int(env.DATABASE_POOL_MAX, 10),
    logLevel: env.LOG_LEVEL ?? "info",

    sqs: {
      region: env.AWS_REGION ?? "us-east-1",
      endpoint: env.SQS_ENDPOINT ?? "http://localhost:4566",
      queueName: env.SQS_QUEUE_NAME ?? "wager-transactions.fifo",
      dlqName: env.SQS_DLQ_NAME ?? "wager-transactions-dlq.fifo",
      eventsQueueName: env.SQS_EVENTS_QUEUE_NAME ?? "wagering-events.fifo",
      consumerName: env.SQS_CONSUMER_NAME ?? "wager-transactions-consumer",
      maxReceiveCount: int(env.SQS_MAX_RECEIVE_COUNT, 5),
      retryBaseSeconds: int(env.SQS_RETRY_BASE_SECONDS, 5),
      retryMaxSeconds: int(env.SQS_RETRY_MAX_SECONDS, 300),
      visibilityTimeoutSeconds: int(env.SQS_VISIBILITY_TIMEOUT_SECONDS, 30),
      waitTimeSeconds: int(env.SQS_WAIT_TIME_SECONDS, 5),
      batchSize: int(env.SQS_BATCH_SIZE, 10),
      enabled: bool(env.SQS_CONSUMER_ENABLED, true),
    },

    outbox: {
      enabled: bool(env.OUTBOX_PUBLISHER_ENABLED, true),
      pollIntervalMs: int(env.OUTBOX_POLL_INTERVAL_MS, 500),
      batchSize: int(env.OUTBOX_BATCH_SIZE, 50),
      backoff: { baseDelayMs: 1_000, maxDelayMs: 5 * 60_000 },
    },

    referenceRetry: {
      baseDelayMs: int(env.REFERENCE_RETRY_BASE_MS, 1_000),
      maxDelayMs: int(env.REFERENCE_RETRY_MAX_MS, 60_000),
      maxAttempts: int(env.REFERENCE_RETRY_MAX_ATTEMPTS, 10),
    },
    referenceWorker: {
      enabled: bool(env.REFERENCE_WORKER_ENABLED, true),
      pollIntervalMs: int(env.REFERENCE_WORKER_POLL_INTERVAL_MS, 500),
      batchSize: int(env.REFERENCE_WORKER_BATCH_SIZE, 50),
    },
  };
}
