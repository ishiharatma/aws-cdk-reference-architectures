# Kinesis Data Streams → Lambda — Ordered Stream Processing Without Stuck Shards

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

A Kinesis data stream looks like a queue with a Lambda function behind it, but it behaves very differently when something goes wrong. Records are kept **in order per shard**, and Lambda reads each shard from a checkpoint. With the default settings a batch that keeps failing is retried **until its records expire** (24 hours by default), and nothing behind it on that shard is processed in the meantime. This pattern sets up the stream and the event source mapping so that a poison record costs a bounded amount of time, the skipped batch is recorded in an SQS queue, and alarms tell you when the consumer falls behind.

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
Producers ──PutRecord(s)──> events (Kinesis Data Stream)
  partition key → shard       ON_DEMAND (or PROVISIONED, shardCount)
                              SSE: aws/kinesis (or a customer managed key), retention 24 h
                                 │ per shard, in order
                                 ▼
                 Event source mapping (TRIM_HORIZON)
                 batch 100, window 5 s, parallelizationFactor 2
                 bisectBatchOnError, maxRecordAge 1 h, retryAttempts 3
                 ReportBatchItemFailures, tumbling window (optional)
                    │                                   │ retries exhausted / record too old
                    ▼                                   ▼
          Lambda (Python, inline)            events-consumer-failures (SQS)
          returns {"batchItemFailures":       shard ID + sequence number range,
           [first failed sequenceNumber]}     not the records themselves

CloudWatch alarms ──> SNS (KMS CMK)
  AWS/Lambda IteratorAge (Maximum) > 60 s for 5 min                  → consumer behind or stuck
  AWS/Kinesis GetRecords.IteratorAgeMilliseconds (Maximum) > 60 s    → stream-side view, records close to expiry
  failure queue ApproximateNumberOfMessagesVisible > 0               → a batch was skipped, replay it
```

### Main components

| Component | Role |
| --- | --- |
| `events` stream | On-demand or provisioned capacity, server-side encryption, retention period |
| Consumer function | Inline Python (`lib/lambda/handler.py`). Decodes each record, reports the first failed sequence number, keeps tumbling window state |
| Event source mapping | Starting position, batch size and window, parallelization factor, bisect, record age, retries, partial batch response, on-failure destination |
| `events-consumer-failures` queue | On-failure destination. One message per discarded batch |
| Alarms + SNS topic | Lambda `IteratorAge`, stream `GetRecords.IteratorAgeMilliseconds`, failure queue not empty. ALARM and OK are notified |

## 🎯 Design Decisions

### 1. Ordering per shard is the feature, and the risk

Kinesis routes records by partition key: the same key always goes to the same shard, and Lambda processes one shard's batches one after another. That is why you use a stream (all events of one order, device or account in order) instead of a queue. The consequence is that Lambda cannot skip a failed batch and continue the way an SQS consumer can. Until the batch succeeds or is discarded, the shard (or, with `parallelizationFactor`, that partition key range of the shard) does not move.

### 2. Bound how long a poison record can block a shard

The defaults are `retryAttempts: -1` and `maxRecordAge: -1` (both "infinite"): a record that can never succeed is retried until the stream deletes it. This pattern sets three limits that work together:

- **`bisectBatchOnError: true`** — a failed batch is split in two and each half retried, so the good records next to the poison one get through and the failing part shrinks toward the single bad record.
- **`retryAttempts: 3`** — after that many retries the batch is discarded and sent to the on-failure destination.
- **`maxRecordAge: 1 h`** — records older than this are discarded even if retries remain. This caps the delay a poison record can add, for example after a long outage of a downstream dependency.

Discarding is a deliberate choice: the shard moves on, and the skipped records must be replayed from the failure queue (decision 4). If losing order is worse than losing time for your data, raise the limits instead, and rely on the alarms.

### 3. Partial batch response is a checkpoint, not a list

With `ReportBatchItemFailures`, the handler returns `{"batchItemFailures": [{"itemIdentifier": "<sequenceNumber>"}]}`. For a stream Lambda restarts from the **lowest** reported sequence number and re-sends every record after it, because order must be kept. So the handler reports the first record that failed and stops processing the batch: going on would only process the records after it twice. Records before it are checkpointed and not sent again. An unhandled exception still fails the whole batch (and triggers bisect), which is right for errors that are not about one record.

### 4. The on-failure destination gets metadata, so retention matters

The SQS message for a discarded batch contains the shard ID, the start and end sequence numbers and the reason, not the record data. To replay, read the records with `GetShardIterator` (`AT_SEQUENCE_NUMBER`) and `GetRecords` **while the stream still retains them**. That is why the parameters are validated (`maxRecordAgeSeconds` must not be longer than the retention) and why the failure queue alarm fires on the first message: with 24-hour retention you have less than a day. Raise `retentionHours` (up to 8760) if replays need more time; extended retention costs extra.

### 5. Parallelization factor and concurrency

Lambda runs at most one batch per shard at a time by default. `parallelizationFactor` (1-10) lets it process up to that many batches of one shard concurrently while keeping order per partition key. The maximum concurrency of this mapping is therefore shards × factor. On-demand streams add shards as traffic grows, so the concurrency grows with them; if a downstream has a hard limit, set the function's reserved concurrency or keep the factor low.

### 6. Watch IteratorAge, not Errors

A stuck shard does not necessarily show up as function errors (retries with partial batch responses succeed as invocations), and a mapping that is not polling produces no Lambda metrics at all. Iterator age — how old the newest record of a batch was when it was read — is the signal that the consumer is behind. Two alarms watch it: Lambda's `IteratorAge` (per function) and the stream's `GetRecords.IteratorAgeMilliseconds` (all consumers of the stream). Both use the Maximum statistic, because one stuck shard is enough of a problem.

### 7. On-demand vs provisioned capacity

| | On-demand | Provisioned |
| --- | --- | --- |
| Capacity | Kinesis scales shards with traffic | You set `shardCount` (1 MB/s or 1,000 records/s in, 2 MB/s out per shard) |
| Billing | Per stream hour + per GB written and read | Per shard hour + per PUT payload unit (25 KB) |
| Fits | Unknown or spiky traffic, new workloads | Steady, predictable traffic |

On-demand has a fixed hourly charge per stream, so a small, steady stream is usually cheaper as one provisioned shard (see Cost). The capacity mode can be switched later, a limited number of times per day.

### 8. Encryption: `aws/kinesis` by default, a customer managed key as an option

`encryption: 'MANAGED'` uses the AWS managed key `aws/kinesis`: no key policy to maintain, and the consumer role needs no KMS permissions. `'KMS'` creates a customer managed key; the event source then grants the consumer `kms:Decrypt`, and every producer needs `kms:GenerateDataKey`. cdk-nag (`AwsSolutions-KDS3`) warns about the CMK because of the KMS request cost, so the compliance test suppresses it only for that opt-in.

### 9. `TRIM_HORIZON` and tumbling windows

`TRIM_HORIZON` starts with the oldest retained record, so a new or re-created mapping does not silently skip what was written before it existed (`LATEST` would). The handler must be idempotent anyway: retries and bisect re-send records. The optional tumbling window (`tumblingWindowSeconds`, up to 15 minutes) passes `state` from one invocation of a window to the next; the sample handler counts records and logs the total on the final invocation of each window.

### Kinesis or SQS?

| | Kinesis Data Streams | SQS standard ([sqs-lambda-dlq-redrive](../sqs-lambda-dlq-redrive/README.md)) |
| --- | --- | --- |
| Order | Per shard / partition key | None (FIFO queues: per message group) |
| Failed item | Blocks its shard until retried successfully or discarded | Returns to the queue; others continue |
| Retry setting | `retryAttempts`, `maxRecordAge`, bisect on the mapping | `maxReceiveCount` on the queue |
| Failure path | On-failure destination (metadata only) | DLQ (the message itself) + redrive |
| Several consumers | Yes, each reads the whole stream (enhanced fan-out for dedicated throughput) | One message goes to one consumer |
| Replay | Re-read by position while retained | No |

Pick a stream when order or replay by several consumers matters; pick a queue for independent work items.

## ⚙️ Parameters

`parameters/dev-params.ts`:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `stream.encryption` | `MANAGED` | `MANAGED` (`aws/kinesis`) or `KMS` (customer managed key) |
| `stream.capacityMode` / `shardCount` | `ON_DEMAND` / 1 | `shardCount` is used only with `PROVISIONED` |
| `stream.retentionHours` | 24 | 24-8760 |
| `consumer.timeoutSeconds` / `memorySize` | 60 / 256 | Function settings |
| `consumer.batchSize` / `maxBatchingWindowSeconds` | 100 / 5 | Records per invocation, wait to fill a batch |
| `consumer.parallelizationFactor` | 2 | Concurrent batches per shard (1-10) |
| `consumer.bisectBatchOnError` | `true` | Split a failed batch |
| `consumer.maxRecordAgeSeconds` | 3600 | Discard older records (must not exceed the retention) |
| `consumer.retryAttempts` | 3 | Retries before discarding |
| `consumer.tumblingWindowSeconds` | unset | Optional tumbling window (1-900) |
| `alarms.iteratorAgeMilliseconds` / `EvaluationPeriods` | 60000 / 5 | Both iterator age alarms |
| `alarms.notificationEmail` | unset | Subscribes an e-mail address to the alarm topic |

## 🚀 Deploy and try it

```bash
cd infrastructure
npm ci
cd workspaces/kinesis-streams-lambda
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

Write one good and one poison record (AWS CLI v2) and follow the logs:

```bash
STREAM=<project>-dev-events
aws kinesis put-record --stream-name "$STREAM" --partition-key order-1 \
  --cli-binary-format raw-in-base64-out --data '{"id":"order-1"}'
aws kinesis put-record --stream-name "$STREAM" --partition-key order-2 \
  --cli-binary-format raw-in-base64-out --data 'not json'
aws logs tail /aws/lambda/<project>-dev-events-consumer --follow

# After the retries the failure queue gets the shard and sequence numbers of the skipped batch
aws sqs receive-message --queue-url <FailureQueueUrl output>

# Replay: read the records back from the sequence number in that message
ITER=$(aws kinesis get-shard-iterator --stream-name "$STREAM" --shard-id <shardId> \
  --shard-iterator-type AT_SEQUENCE_NUMBER --starting-sequence-number <startSequenceNumber> \
  --query ShardIterator --output text)
aws kinesis get-records --shard-iterator "$ITER" --limit 10
```

## 📊 Observed results

| Test | Result |
| --- | --- |
| 5 good records and a poison one (4th) with the same partition key | Records 1–3 processed once, the poison one skipped after its retries, then the last two processed in order |
| Time the poison record blocked the shard | About 2 s |
| Failure queue | `RetryAttemptsExhausted`, `approximateInvokeCount: 4`, `batchSize: 1`, with the shard ID and sequence numbers |
| Replay from that sequence number | `get-records` returned the poison record and the two after it |
| Failure queue alarm | ALARM about 3 minutes after the batch was discarded; published to the topic |

- **Three retries can be over in 2 seconds.** `retryAttempts` counts attempts, not time. If a downstream service is down for longer than that, good records are discarded too and must be replayed from the failure queue. To ride out short outages, raise `retryAttempts` and let `maxRecordAge` set the limit.
- **Not tested**: the provisioned, CMK and tumbling window variants, a rising iterator age, and e-mail delivery.

## 🧪 Tests

```bash
npm test -w workspaces/kinesis-streams-lambda
```

| Test | What it checks |
| --- | --- |
| `test/unit/kinesis-streams-lambda.test.ts` | Stream mode, encryption and retention, every event source mapping setting, consumer IAM, failure queue, the three alarms and their actions, the provisioned + CMK + tumbling window variant, parameter validation |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions for both variants |
| `test/snapshot/snapshot.test.ts` | Template and resource counts for both variants |

## 💰 Cost (estimate)

ap-northeast-1, rough monthly figure for a low-traffic sample (a few GB a month). This is an estimate, not a quote; check the Kinesis Data Streams pricing page for current Region prices:

| Item | USD/month |
| --- | --- |
| Kinesis on-demand: per-stream hourly charge (~730 h) + per-GB write/read | roughly 30-40 |
| Kinesis provisioned, 1 shard instead (shard hours + PUT payload units) | roughly 11-15 |
| Lambda (polling is free for Kinesis; invocations and duration only) | < 1 |
| CloudWatch alarms (3) | 0.30 |
| KMS keys: 1 (alarm topic), + 1 and request charges with `encryption: 'KMS'` | 1-2+ |
| SQS failure queue | ~0 |

The fixed stream charge dominates at low volume. Extended retention and enhanced fan-out are extra.

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

The stream, queue, log group and KMS keys are created with `DESTROY` (keys are scheduled for deletion after the KMS waiting period). Records still in the stream are lost.

## 📚 References

- [Using Lambda with Kinesis Data Streams](https://docs.aws.amazon.com/lambda/latest/dg/with-kinesis.html)
- [Lambda event source mappings](https://docs.aws.amazon.com/lambda/latest/dg/invocation-eventsourcemapping.html)
- [Choose the data stream capacity mode](https://docs.aws.amazon.com/streams/latest/dev/how-do-i-size-a-stream.html)
- [Data protection in Kinesis Data Streams (server-side encryption)](https://docs.aws.amazon.com/streams/latest/dev/server-side-encryption.html)
- [Monitor Kinesis Data Streams with CloudWatch](https://docs.aws.amazon.com/streams/latest/dev/monitoring-with-cloudwatch.html)
- [Amazon Kinesis Data Streams pricing](https://aws.amazon.com/kinesis/data-streams/pricing/)
