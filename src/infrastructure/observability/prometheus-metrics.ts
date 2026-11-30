import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { Metrics } from "@/application/observability";

/** Prometheus implementation of the Metrics port, scraped at GET /metrics. */
export class PrometheusMetrics implements Metrics {
  readonly registry = new Registry();

  private readonly transactions = new Counter({
    name: "wagering_transactions_total",
    help: "Wager transactions by resulting status, channel and failure code",
    labelNames: ["status", "channel", "failure_code"] as const,
    registers: [this.registry],
  });
  private readonly duplicates = new Counter({
    name: "wagering_duplicates_detected_total",
    help: "Duplicate submissions caught by idempotency key or inbox",
    labelNames: ["kind"] as const,
    registers: [this.registry],
  });
  private readonly lockConflicts = new Counter({
    name: "wagering_lock_conflicts_total",
    help: "Concurrency conflicts (unique violations from racing writers, lock timeouts, deadlocks)",
    labelNames: ["kind"] as const,
    registers: [this.registry],
  });
  private readonly retries = new Counter({
    name: "wagering_retries_total",
    help: "Retries scheduled (sqs redelivery, outbox publish, reference lookup)",
    labelNames: ["kind"] as const,
    registers: [this.registry],
  });
  private readonly dlq = new Counter({
    name: "wagering_dlq_messages_total",
    help: "Messages sent to the dead-letter queue, by reason",
    labelNames: ["reason"] as const,
    registers: [this.registry],
  });
  private readonly latency = new Histogram({
    name: "wagering_processing_duration_seconds",
    help: "End-to-end processing latency of one submission",
    labelNames: ["channel"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });
  private readonly outboxLagGauge = new Gauge({
    name: "wagering_outbox_lag_seconds",
    help: "Age of the oldest unpublished outbox message (0 when empty)",
    registers: [this.registry],
  });
  private readonly reconciliations = new Counter({
    name: "wagering_reconciliations_total",
    help: "Reconciliation runs by result",
    labelNames: ["result"] as const,
    registers: [this.registry],
  });

  constructor(instanceId: string) {
    this.registry.setDefaultLabels({ instance_id: instanceId });
    collectDefaultMetrics({ register: this.registry });
  }

  transactionOutcome(status: string, channel: "http" | "sqs" | "worker", failureCode?: string): void {
    this.transactions.inc({ status, channel, failure_code: failureCode ?? "" });
  }
  duplicateDetected(kind: "idempotency" | "inbox"): void {
    this.duplicates.inc({ kind });
  }
  lockConflict(kind: string): void {
    this.lockConflicts.inc({ kind });
  }
  retry(kind: "sqs" | "outbox" | "reference"): void {
    this.retries.inc({ kind });
  }
  deadLettered(reason: string): void {
    this.dlq.inc({ reason });
  }
  processingLatency(channel: "http" | "sqs" | "worker", seconds: number): void {
    this.latency.observe({ channel }, seconds);
  }
  outboxLag(seconds: number): void {
    this.outboxLagGauge.set(seconds);
  }
  reconciliation(consistent: boolean): void {
    this.reconciliations.inc({ result: consistent ? "consistent" : "divergent" });
  }
}
