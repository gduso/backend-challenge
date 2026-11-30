#!/bin/bash
# Creates the wagering FIFO queue and its dead-letter queue.
# Runs inside LocalStack once SQS is ready (mounted into /etc/localstack/init/ready.d).
set -euo pipefail

DLQ_NAME="wager-transactions-dlq.fifo"
QUEUE_NAME="wager-transactions.fifo"
MAX_RECEIVE_COUNT="${SQS_MAX_RECEIVE_COUNT:-5}"

awslocal sqs create-queue \
  --queue-name "$DLQ_NAME" \
  --attributes FifoQueue=true,ContentBasedDeduplication=false

DLQ_ARN=$(awslocal sqs get-queue-attributes \
  --queue-url "$(awslocal sqs get-queue-url --queue-name "$DLQ_NAME" --query QueueUrl --output text)" \
  --attribute-names QueueArn --query Attributes.QueueArn --output text)

# Broker-side dedup and ordering are an optimisation only — the database
# (inbox + idempotency constraints) remains the source of truth.
awslocal sqs create-queue \
  --queue-name "$QUEUE_NAME" \
  --attributes "{
    \"FifoQueue\": \"true\",
    \"ContentBasedDeduplication\": \"false\",
    \"VisibilityTimeout\": \"30\",
    \"RedrivePolicy\": \"{\\\"deadLetterTargetArn\\\":\\\"$DLQ_ARN\\\",\\\"maxReceiveCount\\\":\\\"$MAX_RECEIVE_COUNT\\\"}\"
  }"

# Integration events published by the transactional outbox. FIFO per aggregate
# (MessageGroupId = aggregateId) with MessageDeduplicationId = eventId, so a
# re-publication within 5 minutes is dropped by the broker; consumers must
# still deduplicate by eventId beyond that window.
awslocal sqs create-queue \
  --queue-name "wagering-events.fifo" \
  --attributes FifoQueue=true,ContentBasedDeduplication=false

echo "SQS queues ready: $QUEUE_NAME -> $DLQ_NAME (maxReceiveCount=$MAX_RECEIVE_COUNT), wagering-events.fifo"
