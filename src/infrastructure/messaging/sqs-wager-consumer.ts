import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import type { ConsumeWagerMessage } from "@/application/messaging/consume-wager-message";
import type { Logger, Metrics } from "@/application/observability";
import type { AppConfig } from "@/config";
import type { QueueUrls } from "./sqs";

const SHUTDOWN_GRACE_MS = 10_000;

/**
 * Long-polling SQS consumer.
 *
 * - ack (DeleteMessage) happens only AFTER the use case committed;
 * - transient failures extend the visibility timeout with exponential backoff
 *   and let the broker redeliver; the RedrivePolicy (maxReceiveCount) moves
 *   the message to the DLQ once attempts are exhausted;
 * - permanent failures are copied to the DLQ immediately, then deleted;
 * - messages of one MessageGroupId are handled in order, groups in parallel;
 * - on stop() (SIGTERM) polling stops, in-flight messages are allowed to
 *   finish for a grace period, and any still running get their visibility
 *   reset to 0 so another instance picks them up right away.
 */
export class SqsWagerConsumer {
  private running = false;
  private loop?: Promise<void>;
  private pollAbort?: AbortController;
  private readonly inFlight = new Map<string, { message: Message; done: Promise<void> }>();

  constructor(
    private readonly client: SQSClient,
    private readonly urls: QueueUrls,
    private readonly handler: ConsumeWagerMessage,
    private readonly config: AppConfig["sqs"],
    private readonly logger: Logger,
    private readonly metrics: Metrics,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.poll();
    this.logger.info("sqs consumer started", { queue: this.config.queueName });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.pollAbort?.abort();
    await this.loop?.catch(() => {});

    const pending = [...this.inFlight.values()];
    const finished = await Promise.race([
      Promise.allSettled(pending.map((p) => p.done)).then(() => true),
      Bun.sleep(SHUTDOWN_GRACE_MS).then(() => false),
    ]);
    if (!finished) {
      // Still running: hand them back now instead of waiting for the visibility timeout.
      await Promise.allSettled([...this.inFlight.values()].map(({ message }) => this.changeVisibility(message, 0)));
    }
    this.logger.info("sqs consumer stopped", { releasedMessages: finished ? 0 : this.inFlight.size });
  }

  /** Processes one receive batch; exposed for deterministic tests. */
  async pollOnce(waitTimeSeconds = this.config.waitTimeSeconds): Promise<number> {
    const queueUrl = await this.urls.get(this.config.queueName);
    this.pollAbort = new AbortController();
    const response = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: this.config.batchSize,
        WaitTimeSeconds: waitTimeSeconds,
        VisibilityTimeout: this.config.visibilityTimeoutSeconds,
        MessageSystemAttributeNames: ["ApproximateReceiveCount", "MessageGroupId"],
        MessageAttributeNames: ["All"],
      }),
      { abortSignal: this.pollAbort.signal },
    );
    const messages = response.Messages ?? [];

    // Preserve order inside a message group; process groups concurrently.
    const groups = new Map<string, Message[]>();
    for (const m of messages) {
      const group = m.Attributes?.MessageGroupId ?? m.MessageId ?? "";
      groups.set(group, [...(groups.get(group) ?? []), m]);
    }
    await Promise.all(
      [...groups.values()].map(async (group) => {
        for (const message of group) await this.track(message, () => this.process(queueUrl, message));
      }),
    );
    return messages.length;
  }

  private async poll(): Promise<void> {
    while (this.running) {
      try {
        await this.pollOnce();
      } catch (error) {
        if (!this.running) break;
        this.logger.warn("sqs receive failed; backing off", {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        await Bun.sleep(1_000);
      }
    }
  }

  private async track(message: Message, work: () => Promise<void>): Promise<void> {
    const id = message.ReceiptHandle ?? message.MessageId ?? crypto.randomUUID();
    const done = work().finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, { message, done });
    await done;
  }

  private async process(queueUrl: string, message: Message): Promise<void> {
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? "1");
    const decision = await this.handler.handle({
      body: message.Body ?? "",
      brokerMessageId: message.MessageId,
      receiveCount,
    });

    switch (decision.action) {
      case "ack":
        await this.client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }));
        return;

      case "retry": {
        if (receiveCount >= this.config.maxReceiveCount) {
          // The broker moves it to the DLQ on the next receive (RedrivePolicy).
          this.metrics.deadLettered("MAX_RECEIVES_EXCEEDED");
          this.logger.error("wager message exhausted retries; broker will dead-letter it", {
            brokerMessageId: message.MessageId,
            receiveCount,
            reason: decision.reason,
          });
        }
        const { retryBaseSeconds, retryMaxSeconds } = this.config;
        const delay = Math.min(retryMaxSeconds, retryBaseSeconds * 2 ** (receiveCount - 1));
        await this.changeVisibility(message, delay);
        return;
      }

      case "dead-letter":
        await this.client.send(
          new SendMessageCommand({
            QueueUrl: await this.urls.get(this.config.dlqName),
            MessageBody: message.Body ?? "",
            MessageGroupId: message.Attributes?.MessageGroupId ?? "dead-letter",
            MessageDeduplicationId: message.MessageId,
            MessageAttributes: {
              deadLetterReason: { DataType: "String", StringValue: decision.reason },
              originalMessageId: { DataType: "String", StringValue: message.MessageId ?? "unknown" },
            },
          }),
        );
        await this.client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }));
        return;
    }
  }

  private async changeVisibility(message: Message, seconds: number): Promise<void> {
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: await this.urls.get(this.config.queueName),
        ReceiptHandle: message.ReceiptHandle,
        VisibilityTimeout: seconds,
      }),
    );
  }
}
