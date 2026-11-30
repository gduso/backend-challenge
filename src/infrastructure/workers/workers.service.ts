import { Inject, Injectable, type OnApplicationBootstrap, type BeforeApplicationShutdown } from "@nestjs/common";
import type { AppConfig } from "@/config";
import type { Logger, Metrics } from "@/application/observability";
import type { WageringReadModel } from "@/application/queries";
import { PublishOutbox } from "@/application/messaging/publish-outbox";
import { ProcessPendingReferences } from "@/application/wagering/process-pending-references";
import { SqsWagerConsumer } from "../messaging/sqs-wager-consumer";
import { CONFIG, LOGGER, METRICS, READ_MODEL } from "../tokens";
import { PollingLoop } from "./polling-loop";

/**
 * Starts the background workers with the application and stops them BEFORE
 * the HTTP server and the database pool shut down, so in-flight work can
 * commit (or hand its message back) during SIGTERM.
 */
@Injectable()
export class WorkersService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly loops: PollingLoop[] = [];

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(METRICS) private readonly metrics: Metrics,
    @Inject(READ_MODEL) private readonly read: WageringReadModel,
    @Inject(PublishOutbox) private readonly publishOutbox: PublishOutbox,
    @Inject(ProcessPendingReferences) private readonly pendingReferences: ProcessPendingReferences,
    @Inject(SqsWagerConsumer) private readonly consumer: SqsWagerConsumer,
  ) {}

  onApplicationBootstrap(): void {
    const { outbox, referenceWorker, sqs } = this.config;

    if (outbox.enabled) {
      this.loops.push(
        new PollingLoop(
          "outbox-publisher",
          outbox.pollIntervalMs,
          async () => {
            const { claimed } = await this.publishOutbox.publishBatch();
            this.metrics.outboxLag(await this.read.outboxLagSeconds());
            return claimed > 0;
          },
          this.logger,
        ),
      );
    }
    if (referenceWorker.enabled) {
      this.loops.push(
        new PollingLoop(
          "pending-reference-worker",
          referenceWorker.pollIntervalMs,
          async () => (await this.pendingReferences.runOnce()).scanned > 0,
          this.logger,
        ),
      );
    }
    for (const loop of this.loops) loop.start();
    if (sqs.enabled) this.consumer.start();

    this.logger.info("workers started", {
      instanceId: this.config.instanceId,
      outboxPublisher: outbox.enabled,
      referenceWorker: referenceWorker.enabled,
      sqsConsumer: sqs.enabled,
    });
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.logger.info("shutting down workers", { signal, instanceId: this.config.instanceId });
    await Promise.all([this.consumer.stop(), ...this.loops.map((loop) => loop.stop())]);
  }
}
