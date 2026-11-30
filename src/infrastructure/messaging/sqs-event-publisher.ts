import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import type { OutboxMessage } from "@/domain/messaging/outbox-message";
import type { EventPublisher } from "@/application/ports";
import type { QueueUrls } from "./sqs";

/**
 * Publishes integration events to a FIFO queue.
 *   MessageGroupId          = aggregateId → per-aggregate ordering, parallel across aggregates
 *   MessageDeduplicationId  = eventId     → broker drops re-publications within 5 minutes
 * Consumers still deduplicate by eventId: the broker window is an optimisation.
 */
export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly client: SQSClient,
    private readonly urls: QueueUrls,
    private readonly queueName: string,
  ) {}

  async publish(message: OutboxMessage): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: await this.urls.get(this.queueName),
        MessageBody: JSON.stringify(message.payload),
        MessageGroupId: message.aggregateId,
        MessageDeduplicationId: message.id,
        MessageAttributes: {
          eventType: { DataType: "String", StringValue: message.eventType },
          eventId: { DataType: "String", StringValue: message.id },
        },
      }),
    );
  }
}
