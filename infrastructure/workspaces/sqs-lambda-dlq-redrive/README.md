# SQS → Lambda with a Dead-Letter Queue and Redrive — Reliable Asynchronous Processing

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

"Put a queue in front of a Lambda function" is easy. Making it *reliable* is where most of the settings live: one bad message must not send a whole batch back to the queue, a message that can never succeed must leave the queue instead of looping until it expires, someone must be told when that happens, and once the bug is fixed the messages must go back without a script. This pattern wires all of that with an SQS standard queue, a Lambda event source mapping with partial batch responses, a dead-letter queue (DLQ), two alarms, and an IAM policy for the operator who redrives the DLQ.

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
Producer ──SendMessage──> orders (SQS standard, SSE-SQS or SSE-KMS)
                            │  visibility timeout = 6 × function timeout + batching window
                            │  redrive policy: maxReceiveCount = 3 ──────────────┐
                            ▼                                                     ▼
              Event source mapping                                     orders-dlq (retention 14 d > 4 d)
              batch 10, window 5 s, maxConcurrency 5                    redrive allow policy: only "orders"
              ReportBatchItemFailures                                            │
                            ▼                                                     │ StartMessageMoveTask
              Lambda (Python, inline)                                            │ (operator, after the fix)
              returns {"batchItemFailures": [failed IDs]}  <──── back to orders ──┘

CloudWatch alarms ──> SNS (KMS CMK)
  ApproximateAgeOfOldestMessage (orders) > 300 s for 3 min   → consumer is behind or stuck
  ApproximateNumberOfMessagesVisible (orders-dlq) > 0         → a message gave up, a person must look
```

### Main components

| Component | Role |
| --- | --- |
| `orders` queue | Source queue. Visibility timeout derived from the function timeout, redrive policy to the DLQ |
| `orders-dlq` queue | Keeps failed messages for 14 days. Its redrive allow policy accepts only `orders` as a source |
| Consumer function | Inline Python (`lib/lambda/handler.py`). Processes each record and returns the IDs that failed |
| Event source mapping | Batch size, batching window, `maxConcurrency` and `ReportBatchItemFailures` |
| Alarms + SNS topic | Backlog age on the source, any message in the DLQ. ALARM and OK are both notified |
| `RedriveOperatorPolicy` | Managed policy for the person who inspects the DLQ and runs the message move task |
| `lib/constructs/queue-settings.ts` | The visibility timeout formula and parameter validation, unit-tested |

## 🎯 Design Decisions

### 1. Partial batch response instead of "all or nothing"

Without `ReportBatchItemFailures`, one exception in a batch of 10 makes Lambda return all 10 messages to the queue: the 9 good ones are processed again, and the bad one keeps dragging its neighbours with it until it reaches the DLQ. With it, the handler catches failures per record and returns `{"batchItemFailures": [{"itemIdentifier": "<messageId>"}]}`. Lambda deletes the rest. Two details in the handler matter:

- Always return the structure. An empty list means "all succeeded". An unhandled exception still fails the whole batch, which is the right thing for errors that are not about one message (for example the database is down).
- Failures reported this way are **not** Lambda `Errors`: the invocation succeeded. That is why the alarms watch the queues, not the function's error count.

### 2. Visibility timeout = 6 × function timeout (+ batching window)

When the function is throttled, the event source mapping retries the invocation while the messages stay in flight. If the visibility timeout is shorter than that, the messages become visible again and are received a second time, by another poller, while the first attempt may still be running. AWS recommends at least six times the function timeout. This pattern adds the maximum batching window, because a message is already invisible while the mapping waits to fill the batch. With the defaults: 6 × 30 s + 5 s = 185 s. The formula lives in `visibilityTimeoutSeconds()` and the unit test asserts the synthesized value. (cdk-nag ships a rule for this, `LambdaEventSourceSQSVisibilityTimeout`, but it is not part of the AwsSolutions pack, so the test does the check.)

### 3. `maxConcurrency` on the event source mapping, not reserved concurrency

Reserved concurrency limits the function, but the pollers do not know about it: they keep invoking, get throttled, and the throttled messages count as receives and can end in the DLQ without ever running. `maxConcurrency` (2-1000) limits how many concurrent invocations this mapping makes, so a downstream that can take five parallel writers gets five, and the rest of the messages simply wait in the queue.

### 4. `maxReceiveCount` and where the "retry" happens

There is no Lambda retry setting for SQS. The retry is the queue: each failed receive makes the message visible again after the visibility timeout, and after `maxReceiveCount` (3) receives SQS moves it to the DLQ. Lambda on-failure destinations and the function DLQ apply to asynchronous invocations, not to SQS event source mappings, so the queue's redrive policy is the only failure path here. Keep `maxReceiveCount` small enough that a poison message leaves quickly, but above 1 so that a short dependency outage does not fill the DLQ.

### 5. The DLQ keeps messages longer than the source

For a standard queue, the enqueue timestamp of a message does not change when it moves to the DLQ. A message that spent 3 days and 23 hours in a 4-day source queue would expire from a 4-day DLQ one hour later. The DLQ uses the 14-day maximum and the parameters are validated (`dlqRetentionDays` must be longer than `retentionDays`).

### 6. The DLQ accepts only this source queue

`redriveAllowPolicy: byQueue` with the source ARN stops other queues from using this DLQ by mistake, so a message in it always means "the orders consumer gave up". The source queue already references the DLQ ARN, so the DLQ cannot reference the source queue object without a circular dependency. The source ARN is therefore built from the fixed queue name with `Stack.formatArn`.

### 7. Encryption: SSE-SQS by default, a customer managed key as an option

`encryption: 'SQS_MANAGED'` needs no key and no KMS calls. `'KMS'` creates one customer managed key for both queues (with a 5-minute data key reuse period to limit KMS requests). Using one key for both means the consumer and the redrive operator need decrypt permissions on one key only. CDK grants the consumer `kms:Decrypt` through the event source; the operator policy adds `kms:Decrypt` and `kms:GenerateDataKey` because the move task reads from the DLQ and writes to the source.

### 8. At-least-once delivery means the handler must be idempotent

A standard queue can deliver a message more than once, and a partly failed batch is not a transaction: a message can be retried after its side effects already happened. Make the work idempotent with a business key, for example a DynamoDB `PutItem` with `attribute_not_exists(pk)`, an upsert, or Powertools for AWS Lambda's idempotency utility. Do not rely on the SQS message ID: a producer that retries a send creates a new message ID for the same business event.

## 🔁 Redriving the DLQ

After the cause is fixed, move the messages back with a message move task. Without `--destination-arn`, each message returns to the queue it came from:

```bash
DLQ_ARN=$(aws cloudformation describe-stacks --stack-name <project>-<env>-sqs-lambda-dlq-redrive \
  --query "Stacks[0].Outputs[?OutputKey=='DeadLetterQueueArn'].OutputValue" --output text)

# Look at a few messages first (they become visible again after the visibility timeout)
aws sqs receive-message --queue-url <DeadLetterQueueUrl> --max-number-of-messages 5 --attribute-names All

# Move them back, throttled to 10 messages per second
aws sqs start-message-move-task --source-arn "$DLQ_ARN" --max-number-of-messages-per-second 10

# Progress, and cancel if the consumer starts failing again
aws sqs list-message-move-tasks --source-arn "$DLQ_ARN"
aws sqs cancel-message-move-task --task-handle <TaskHandle>
```

Attach the `RedriveOperatorPolicyArn` output to the role or group that runs these commands. The same operation is the "Start DLQ redrive" button in the SQS console.

## ⚙️ Parameters

`parameters/dev-params.ts`:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `queue.encryption` | `SQS_MANAGED` | `SQS_MANAGED` (SSE-SQS) or `KMS` (customer managed key) |
| `queue.retentionDays` / `dlqRetentionDays` | 4 / 14 | DLQ must be longer |
| `queue.maxReceiveCount` | 3 | Receives before a message moves to the DLQ |
| `consumer.timeoutSeconds` | 30 | Function timeout; the visibility timeout is derived from it |
| `consumer.batchSize` / `maxBatchingWindowSeconds` | 10 / 5 | Above 10 messages needs a window > 0 |
| `consumer.maxConcurrency` | 5 | Concurrent invocations by the mapping (2-1000) |
| `alarms.oldestMessageAgeSeconds` / `EvaluationPeriods` | 300 / 3 | Backlog alarm |
| `alarms.notificationEmail` | unset | Subscribes an e-mail address to the alarm topic |

## 🚀 Deploy and try it

```bash
cd infrastructure
npm ci
cd workspaces/sqs-lambda-dlq-redrive
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

Then send one good and one poison message and watch the poison one reach the DLQ after three receives (about 3 × 185 s):

```bash
QUEUE_URL=<SourceQueueUrl output>
aws sqs send-message --queue-url "$QUEUE_URL" --message-body '{"orderId": "o-1"}'
aws sqs send-message --queue-url "$QUEUE_URL" --message-body '{"orderId": "o-2", "fail": true}'
aws logs tail /aws/lambda/<project>-dev-orders-consumer --follow
aws sqs get-queue-attributes --queue-url <DeadLetterQueueUrl> --attribute-names ApproximateNumberOfMessages
```

## 📊 Observed results

| Test | Result |
| --- | --- |
| Batch of two good messages and one poison message | The good ones were processed once and deleted; only the poison one came back |
| Poison message | Received 3 times, about 3 minutes apart, and in the DLQ about 9 minutes after the send |
| `orders-dlq-not-empty` alarm | ALARM about 12 minutes after the redrive, once the message had failed three more times; published to the topic |
| `orders-oldest-message-age` alarm | ALARM about 10 minutes after the send: one poison message is enough, so check the DLQ too before you suspect the consumer |
| Redrive without `--destination-arn` | `COMPLETED`, 1 message moved back to the source queue within 15 s |

- **A redrive resets the receive count.** The poison message came back with `ApproximateReceiveCount` 1 and was tried another three times. Fix the cause first, or it makes the same trip again.
- **Not tested**: the SSE-KMS variant, throttling at `maxConcurrency`, a redrive with only the operator policy, and e-mail delivery.

## 🧪 Tests

```bash
npm test -w workspaces/sqs-lambda-dlq-redrive
```

| Test | What it checks |
| --- | --- |
| `test/unit/sqs-lambda-dlq-redrive.test.ts` | Visibility timeout formula, redrive policy, DLQ retention and redrive allow policy, ESM settings, TLS-only queue policies, alarms, operator policy, SSE-KMS variant, parameter validation |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions with SSE-SQS and with SSE-KMS |
| `test/snapshot/snapshot.test.ts` | Template and resource counts for both variants |

## 💰 Cost (estimate)

ap-northeast-1, rough monthly figure for a low-traffic sample (1 million messages a month). This is an estimate, not a quote:

| Item | Calculation | USD/month |
| --- | --- | --- |
| SQS requests | ~3 M requests (send, receive, delete; empty receives of the long-polling mapping add a little) × $0.40 per million after the 1 M free tier | ~1 |
| Lambda | 1 M requests / 10 per batch = 100 k invocations, 256 MB, ~200 ms | < 1 |
| CloudWatch alarms | 2 × $0.10 | 0.20 |
| KMS keys | 1 (alarm topic) × $1.00, + $1.00 with `encryption: 'KMS'` | 1-2 |
| **Total** | | **about 2-4** |

Logs and SNS are not included. The event source mapping polls the queue even when it is empty, which is billed as SQS requests.

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

Queues, the log group and the KMS keys are created with `DESTROY` (keys are scheduled for deletion after the KMS waiting period). Messages still in the queues are lost.

## 📚 References

- [Using Lambda with Amazon SQS](https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html)
- [Handling errors for an SQS event source in Lambda](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html)
- [Configuring scaling behavior for SQS event source mappings](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-scaling.html)
- [Using dead-letter queues in Amazon SQS](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html)
- [StartMessageMoveTask](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_StartMessageMoveTask.html)
