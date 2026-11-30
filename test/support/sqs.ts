import {
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import { newId } from "@/domain/shared/id";
import { loadConfig, type AppConfig } from "@/config";
import { createSqsClient, QueueUrls } from "@/infrastructure/messaging/sqs";

export interface TestQueues {
  client: SQSClient;
  urls: QueueUrls;
  sqsConfig: AppConfig["sqs"];
}

/**
 * Creates an isolated set of FIFO queues (main + DLQ with RedrivePolicy +
 * events) with unique names, so tests never see each other's messages.
 */
export async function createTestQueues(options: { maxReceiveCount?: number } = {}): Promise<TestQueues> {
  const maxReceiveCount = options.maxReceiveCount ?? 2;
  const base = loadConfig().sqs;
  const client = createSqsClient(base);
  const suffix = newId().slice(-12);
  const names = {
    queueName: `wager-test-${suffix}.fifo`,
    dlqName: `wager-test-dlq-${suffix}.fifo`,
    eventsQueueName: `events-test-${suffix}.fifo`,
  };

  const dlq = await client.send(
    new CreateQueueCommand({ QueueName: names.dlqName, Attributes: { FifoQueue: "true" } }),
  );
  const { Attributes } = await client.send(
    new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ["QueueArn"] }),
  );
  await client.send(
    new CreateQueueCommand({
      QueueName: names.queueName,
      Attributes: {
        FifoQueue: "true",
        VisibilityTimeout: "30",
        RedrivePolicy: JSON.stringify({ deadLetterTargetArn: Attributes?.QueueArn, maxReceiveCount: String(maxReceiveCount) }),
      },
    }),
  );
  await client.send(new CreateQueueCommand({ QueueName: names.eventsQueueName, Attributes: { FifoQueue: "true" } }));

  return {
    client,
    urls: new QueueUrls(client),
    sqsConfig: {
      ...base,
      ...names,
      maxReceiveCount,
      retryBaseSeconds: 0, // retry immediately in tests
      retryMaxSeconds: 0,
      waitTimeSeconds: 1,
    },
  };
}

export async function sendWagerMessage(
  q: TestQueues,
  envelope: Record<string, unknown> | string,
  groupId = "wallet",
): Promise<void> {
  const body = typeof envelope === "string" ? envelope : JSON.stringify(envelope);
  await q.client.send(
    new SendMessageCommand({
      QueueUrl: await q.urls.get(q.sqsConfig.queueName),
      MessageBody: body,
      MessageGroupId: groupId,
      MessageDeduplicationId: newId(), // each send is a distinct broker message
    }),
  );
}

/** Drains a queue (deleting what it reads) until it stays empty for one poll. */
export async function drain(q: TestQueues, queueName: string, maxPolls = 10): Promise<Message[]> {
  const url = await q.urls.get(queueName);
  const all: Message[] = [];
  for (let i = 0; i < maxPolls; i++) {
    const { Messages = [] } = await q.client.send(
      new ReceiveMessageCommand({
        QueueUrl: url,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        MessageAttributeNames: ["All"],
      }),
    );
    if (Messages.length === 0) break;
    all.push(...Messages);
    await Promise.all(Messages.map((m) => q.client.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: m.ReceiptHandle }))));
  }
  return all;
}

export function wagerEnvelope(
  data: Record<string, unknown>,
  messageId = newId(),
): { messageId: string; type: string; occurredAt: string; data: Record<string, unknown> } {
  return {
    messageId,
    type: "WagerTransactionRequested",
    occurredAt: new Date().toISOString(),
    data: { idempotencyKey: `${data.providerId}:${data.externalTransactionId}`, ...data },
  };
}
