# SNS → SQS Fan-Out with Subscription Filter Policies — One Event, Many Independent Consumers

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

A producer publishes an order event once; several teams need it, each only some of the events, each at its own pace. The classic answer is SNS → SQS fan-out: one topic, one queue per consumer, and a **subscription filter policy** on each subscription so a queue only receives what its consumer cares about. This pattern builds that with encryption end to end, raw message delivery, two kinds of dead-letter queue, and alarms for the failures that are otherwise silent. A FIFO variant (topic + every queue FIFO) is one parameter away.

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```
                         ┌──────────────────────────────── SNS topic (CMK: TopicKey) ─────────────────────┐
  producer ── Publish ──▶│ <project>-<env>-fanout   (or ...-fanout.fifo)                                  │
  (PublisherPolicy)      └───────┬───────────────────────────┬───────────────────────────┬────────────────┘
                                 │ filter: MessageAttributes │ filter: MessageBody        │ no filter
                                 │ eventType prefix "order." │ amount >= 100000 AND       │ (everything)
                                 │ raw delivery              │ currency in [JPY, USD]     │ raw delivery
                                 ▼                           ▼                            ▼
                        ┌────────────────┐          ┌────────────────┐          ┌────────────────┐
     (CMK: QueueKey)    │  orders queue  │          │ high-value q.  │          │  audit queue   │
                        └───┬───────┬────┘          └───────┬────────┘          └───────┬────────┘
                            │       │ maxReceiveCount       │ maxReceiveCount           │ maxReceiveCount
              Lambda ◀──────┘       ▼                       ▼                           ▼
       (orders consumer,      orders-dlq             high-value-dlq                 audit-dlq        ← queue DLQs
        optional)
     SNS could not deliver to any of the three queues ──────────────────────▶ fanout-subscription-dlq ← subscription DLQ

  CloudWatch alarms ─▶ alarm topic (TopicKey) ─▶ e-mail (optional)
    NumberOfNotificationsFailed, NumberOfNotificationsFilteredOut-InvalidAttributes, depth of each of the 4 DLQs
```

### Main components

| Component | Purpose |
| --- | --- |
| `TopicKey` (KMS CMK) | Encrypts the fan-out topic and the alarm topic. Its key policy also lets `cloudwatch.amazonaws.com` use it, so alarms can publish to the encrypted alarm topic |
| `QueueKey` (KMS CMK) | Encrypts all seven queues. CDK adds a key policy statement for `sns.amazonaws.com` (`kms:Decrypt`, `kms:GenerateDataKey`) limited by `aws:SourceArn` = the topic |
| Fan-out topic | Standard (default) or FIFO with content-based deduplication. TLS-only topic policy (`enforceSSL`) |
| `orders` queue + subscription | Attribute-scope filter: `eventType` starts with `order.`. Consumed by the optional Lambda function |
| `high-value` queue + subscription | Body-scope filter (`FilterPolicyScope: MessageBody`): `amount >= 100000` and `currency` in `JPY`/`USD` |
| `audit` queue + subscription | No filter policy: receives every message |
| Queue DLQs (3) | Each subscriber queue's own redrive policy: messages its consumer received `maxReceiveCount` times |
| Subscription DLQ (1) | The SNS subscription redrive policy of all three subscriptions: messages SNS could not deliver |
| Queue policies | Created by `SqsSubscription` / `Subscription`: `sqs:SendMessage` for `sns.amazonaws.com` with `aws:SourceArn` = topic, plus TLS-only |
| Orders consumer (optional) | Inline Python (3.15) Lambda with partial batch responses |
| `PublisherPolicy` | Managed policy to attach to producers: `sns:Publish` on the topic and the KMS actions on `TopicKey` via SNS only |
| Alarms + alarm topic | Delivery failures, invalid attributes, and any message in any DLQ |

## 🎯 Design Decisions

### 1. SNS fan-out or EventBridge?

Both route one event to many targets. Choose **SNS → SQS** when you need very high throughput and low latency, FIFO ordering end to end (SNS FIFO → SQS FIFO), or simply "one copy per consumer team". Choose **EventBridge** when routing rules are richer than a filter policy (rules on any field with input transformers, many target types, archive and replay, schema registry, cross-account buses). See [eventbridge-custom-bus](../eventbridge-custom-bus/) for the EventBridge side and [sns-basic](../sns-basic/) for SNS protocols other than SQS. In both cases, put a queue in front of each consumer so a slow or broken consumer does not affect the others.

### 2. Filter policy scope: message attributes or message body

- **`MessageAttributes` (default)**: the producer must set message attributes (`eventType` here). Cheap to evaluate, and it keeps routing metadata outside the payload. Here a **prefix match** (`{"prefix": "order."}`) accepts `order.created`, `order.cancelled`, ... without listing them.
- **`MessageBody`** (`filterPolicyWithMessageBody` in CDK): the filter runs on the JSON payload, so producers do not have to duplicate fields as attributes. Here a **numeric match** (`{"numeric": [">=", 100000]}`) and an exact match on `currency`. A body that is not valid JSON is not filtered out quietly: SNS sends it to the subscription DLQ.
- One subscription has one scope; it cannot mix the two. The keys in one policy are ANDed, the values of one key are ORed.
- Filtering is free on the SNS side and saves the consumer from receiving, paying for and discarding events it does not need. A message that matches no subscription is simply not delivered (it is not an error).

### 3. Two different dead-letter queues

| DLQ | Configured on | Catches |
| --- | --- | --- |
| **Subscription DLQ** | SNS subscription `RedrivePolicy` | SNS could not deliver to the queue: queue deleted, queue policy or key policy wrong, KMS key disabled. Also a body that is not JSON on a subscription with a `MessageBody` filter. Client-side errors are not retried by SNS, so without this DLQ the message is lost |
| **Queue DLQ** | SQS queue `RedrivePolicy` | The message reached the queue but its consumer failed `maxReceiveCount` times |

One subscription DLQ is shared by the three subscriptions (the queue policy allows only this topic). Because raw delivery is on, its messages hold only the original body and attributes, not the subscription that failed; use one DLQ per subscription if you need to tell them apart. With a FIFO topic, the subscription DLQ must also be a FIFO queue — the stack makes every queue FIFO for that reason.

### 4. Raw message delivery

Without it, each SQS message body is an SNS JSON envelope (`Type`, `MessageId`, `Message`, `MessageAttributes`, ...) and the consumer has to unwrap it. With `rawMessageDelivery: true` the body is the published message, and SNS message attributes become SQS message attributes. The consumer here reads `record["body"]` directly.

### 5. Encryption: two customer managed keys

SNS must encrypt messages with the queue's key when it sends to an encrypted queue, so the queue key policy must allow `sns.amazonaws.com`. The AWS managed key `aws/sqs` cannot be used for that because its key policy cannot be changed. With the feature flag `@aws-cdk/aws-sns-subscriptions:restrictSqsDescryption` (in `cdk.json`), CDK limits that statement with `aws:SourceArn` = the topic ARN. That reference is why the topic has **its own key**: if the topic were encrypted with the queue key, the key policy would reference the topic and the topic would reference the key — a circular dependency (`FanoutKey -> FanoutTopic -> FanoutKey`, reported by CDK's CloudFormation validation when the tests load the `cdk.json` flags).

Note that `new cdk.App()` in jest does not read `cdk.json`, so `test/helpers.ts` loads its `context` explicitly; otherwise the tests would run without the flag and miss the cycle.

### 6. Alarms for the silent failures

- `NumberOfNotificationsFailed` (AWS/SNS): SNS gave up delivering to a subscription. Usually a policy or key problem right after a change.
- `NumberOfNotificationsFilteredOut-InvalidAttributes` (AWS/SNS): producers send attributes that the filter policies cannot evaluate — a contract break between producer and consumers.
- `ApproximateNumberOfMessagesVisible >= 1` on each of the four DLQs.

The alarm topic is encrypted, so it needs both a topic policy statement and a key policy statement for `cloudwatch.amazonaws.com`; CDK adds neither automatically.

### 7. Standard vs FIFO

`topicType: 'FIFO'` makes the topic `...fanout.fifo` with content-based deduplication and every queue (DLQs included) FIFO. Ordering is per message group (`MessageGroupId` is required on publish), and throughput is lower than a standard topic. Filter policies and raw message delivery work the same. Choose FIFO only when consumers depend on order; idempotent consumers on standard queues are simpler and scale further.

## ⚙️ Parameters

`parameters/dev-params.ts`:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `topicType` | `STANDARD` | `STANDARD` or `FIFO` (topic and all queues) |
| `queues.retentionDays` / `dlqRetentionDays` | 4 / 14 | DLQ must be longer (enqueue timestamp is kept) |
| `queues.maxReceiveCount` | 3 | Receives before a message moves to the queue DLQ |
| `queues.visibilityTimeoutSeconds` | 180 | At least 6 × the consumer timeout |
| `filters.orderEventTypePrefix` | `order.` | Attribute prefix for the orders queue |
| `filters.highValueMinAmount` / `highValueCurrencies` | 100000 / `JPY`,`USD` | Body filter for the high-value queue |
| `consumer.enabled` / `timeoutSeconds` / `batchSize` | true / 30 / 10 | Optional orders consumer |
| `alarms.notificationEmail` | unset | Subscribes an e-mail address to the alarm topic |

## 🚀 Deploy and try it

```bash
cd infrastructure
npm ci
cd workspaces/sns-sqs-fanout-filter
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

Publish three messages and see where they land (the caller needs `PublisherPolicy` or equivalent permissions):

```bash
TOPIC_ARN=<TopicArn output>
# orders + audit (attribute prefix match), not high-value (amount too low)
aws sns publish --topic-arn "$TOPIC_ARN" --message '{"orderId":"o-1","amount":1200,"currency":"JPY"}' \
  --message-attributes '{"eventType":{"DataType":"String","StringValue":"order.created"}}'
# high-value + audit, not orders (eventType does not start with order.)
aws sns publish --topic-arn "$TOPIC_ARN" --message '{"orderId":"o-2","amount":250000,"currency":"USD"}' \
  --message-attributes '{"eventType":{"DataType":"String","StringValue":"payment.captured"}}'
# audit only
aws sns publish --topic-arn "$TOPIC_ARN" --message '{"note":"hello"}'

for q in <ordersQueueUrl> <highvalueQueueUrl> <auditQueueUrl>; do
  aws sqs get-queue-attributes --queue-url "$q" --attribute-names ApproximateNumberOfMessages
done
```

(The orders consumer deletes its messages, so the orders queue stays near 0; check its log group `/aws/lambda/<project>-dev-orders-consumer` instead.) For a FIFO topic add `--message-group-id <id>` to each publish.

## 📊 Observed results

| Test | Result |
| --- | --- |
| `order.created`, 1,200 JPY | orders and audit |
| `payment.captured`, 250,000 USD | high-value and audit |
| No attributes, `{"note":"hello"}` | audit only |
| Raw delivery | The SQS body is the published message; `eventType` arrives as an SQS message attribute |
| Body that is not JSON (`not json`, `order.broken`) | orders and audit received it; the high-value subscription sent it to the **subscription DLQ** |
| The same message in the orders queue | The consumer failed 3 times, 180 s apart; in `orders-dlq` about 9 minutes after the publish |
| `SubscriptionDlqDepth` alarm | ALARM about 2 minutes after the publish; published to the alarm topic |

- **A `MessageBody` filter does not silently drop a body that is not JSON.** The message goes to the subscription DLQ and counts in `NumberOfNotificationsFilteredOut-InvalidMessageBody` and `NumberOfNotificationsRedrivenToDlq`, while `NumberOfNotificationsFailed` stays at 0. The DLQ depth alarm is what catches it. Without a redrive policy there would be no copy to inspect.
- **With raw delivery, the subscription DLQ does not say which subscription failed.** The message holds only the original body and attributes. Use one DLQ per subscription if you need to know.
- **Reading a queue by hand uses up receives.** Each `receive-message` counts toward `maxReceiveCount` (3), so peeking a few times at the high-value or audit queue moves its messages to their DLQs and raises the alarms.
- **Not tested**: the FIFO variant, a delivery failure caused by a queue or key policy, and e-mail delivery.

## 🧪 Tests

```bash
npm test -w workspaces/sns-sqs-fanout-filter
```

| Test | What it checks |
| --- | --- |
| `test/unit/sns-sqs-fanout-filter.test.ts` | Topic/queue encryption, filter policies and scopes, raw delivery, both DLQ kinds, queue policies, key policies, alarm topic policy, alarms, optional consumer, FIFO variant, parameter validation |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions for STANDARD and FIFO |
| `test/snapshot/snapshot.test.ts` | Template and resource counts for both variants |

## 💰 Cost (estimate)

ap-northeast-1, rough monthly figure for a low-traffic sample (1 million publishes a month). This is an estimate, not a quote:

| Item | Calculation | USD/month |
| --- | --- | --- |
| SNS publishes | 1 M × $0.50 per million (first 1 M free); SNS → SQS deliveries are free | 0-0.5 |
| SQS requests | ~2 M deliveries after filtering + receives/deletes, $0.40 per million after 1 M free | ~1-2 |
| KMS | 2 keys × $1.00 + requests (data key reuse 5 min keeps them low) | ~2-3 |
| CloudWatch alarms | 6 × $0.10 | 0.60 |
| Lambda | 1 M / 10 per batch, 256 MB, short | < 1 |
| **Total** | | **about 4-7** |

FIFO topics and queues cost more per request. Logs are not included.

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

Queues, the log group and the KMS keys use `DESTROY` (keys are scheduled for deletion after the KMS waiting period). Messages still in the queues are lost.

## 📚 References

- [Fanout to Amazon SQS queues](https://docs.aws.amazon.com/sns/latest/dg/sns-sqs-as-subscriber.html)
- [Amazon SNS message filtering](https://docs.aws.amazon.com/sns/latest/dg/sns-message-filtering.html)
- [Amazon SNS dead-letter queues (DLQs)](https://docs.aws.amazon.com/sns/latest/dg/sns-dead-letter-queues.html)
- [Amazon SNS raw message delivery](https://docs.aws.amazon.com/sns/latest/dg/sns-large-payload-raw-message-delivery.html)
- [Encryption at rest for Amazon SNS](https://docs.aws.amazon.com/sns/latest/dg/sns-server-side-encryption.html)
- [Monitoring Amazon SNS topics using CloudWatch](https://docs.aws.amazon.com/sns/latest/dg/sns-monitoring-using-cloudwatch.html)
