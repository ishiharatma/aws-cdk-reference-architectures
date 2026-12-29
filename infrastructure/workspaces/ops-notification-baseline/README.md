# Operations Notification Baseline — Account-Level Events in One Readable Topic

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

Workload alarms (CPU, 5xx, unhealthy targets) do not tell you that AWS will retire an instance next week, that last night's backup failed, that a certificate expires in 30 days or that someone signed in as root. Those events exist in EventBridge in every account, but by default nobody receives them. This pattern is the account-level baseline: a small set of EventBridge rules for those events, each turned into a short message (severity, what happened, resource, Region, what to do) and sent to one KMS-encrypted SNS topic, with a dead-letter queue and an alarm so that a lost notification does not go unnoticed.

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```
 home Region (e.g. ap-northeast-1)                         us-east-1 (optional stack)
 ┌──────────────────────────────────────────────┐         ┌──────────────────────────────────────┐
 │ default event bus                             │         │ default event bus                     │
 │  aws.health  issue / scheduledChange          │         │  aws.health (global services:         │
 │  aws.backup  job FAILED / ABORTED / EXPIRED   │         │   IAM, CloudFront, Route 53, ...)     │
 │  aws.acm     certificate approaching expiry   │         │  aws.signin root console sign-in      │
 │  aws.ec2     instance stopped / terminated    │         │                                       │
 │  aws.rds     failure / failover / low storage │         │  rules ── input transformer           │
 │  aws.guardduty severity >= 7                  │         │    │            │ (undeliverable)     │
 │  aws.securityhub CRITICAL (optional)          │         │    ▼            ▼                     │
 │  aws.signin  root console sign-in             │         │  SNS (KMS)    SQS DLQ ─► alarm ─► SNS │
 │        │                                      │         └──────────────────────────────────────┘
 │  rules ── input transformer (readable text)   │
 │        │                     │ (undeliverable after 8 retries / 24 h)
 │        ▼                     ▼                │
 │  SNS topic (CMK)        SQS DLQ ── alarm (>=1) ──► SNS topic
 │        │                                      │
 │        ▼                                      │
 │  e-mail / chat integration                    │
 └──────────────────────────────────────────────┘
```

### Main components

| Component | Purpose |
| --- | --- |
| `NotificationTopicConstruct` | Customer managed KMS key, SNS topic (`enforceSSL`), optional e-mail subscription, SQS dead-letter queue and the "DLQ not empty" alarm |
| `OpsEventRulesConstruct` | One EventBridge rule per notification, each with an input transformer, retry policy and the dead-letter queue |
| `OpsNotificationBaselineStack` (`home`) | All rules for the home Region |
| `OpsNotificationBaselineStack` (`global`) | us-east-1 copy with only AWS Health and the root sign-in rule; skipped when the home Region is us-east-1 |

### Event patterns

| Rule | Source / detail-type | Filter | Severity in the message |
| --- | --- | --- | --- |
| `health-issue` | `aws.health` / `AWS Health Event` | `eventTypeCategory: issue` | HIGH |
| `health-scheduled-change` | `aws.health` / `AWS Health Event` | `eventTypeCategory: scheduledChange` (EC2 retirement and scheduled reboots arrive here) | MEDIUM |
| `health-account-notification` (off) | `aws.health` / `AWS Health Event` | `eventTypeCategory: accountNotification` | LOW |
| `backup-job-failure` | `aws.backup` / `Backup Job State Change`, `Copy Job State Change`, `Restore Job State Change` | `state: FAILED, ABORTED, EXPIRED` | HIGH |
| `acm-certificate-expiration` | `aws.acm` / `ACM Certificate Approaching Expiration` | — | MEDIUM |
| `ec2-instance-state` | `aws.ec2` / `EC2 Instance State-change Notification` | `state: stopped, terminated` (parameter) | LOW |
| `rds-event` | `aws.rds` / `RDS DB Instance Event`, `RDS DB Cluster Event` | `EventCategories: failure, failover, low storage` (parameter) | HIGH |
| `guard-duty-finding` | `aws.guardduty` / `GuardDuty Finding` | `severity: [{ numeric: [">=", 7] }]` | HIGH |
| `security-hub-critical` (off) | `aws.securityhub` / `Security Hub Findings - Imported` | `Severity.Label: CRITICAL`, `Workflow.Status: NEW`, `RecordState: ACTIVE` | CRITICAL |
| `root-sign-in` | `aws.signin` / `AWS Console Sign In via CloudTrail` | `userIdentity.type: Root` | CRITICAL |

A message looks like this (GuardDuty):

```
"[HIGH] GuardDuty: high severity finding"
"Account: 123456789012 / Region: ap-northeast-1"
"Finding: <title>"
"Type: <type> / Severity: 8"
"Resource type: Instance / Finding ID: <id>"
"Time: 2026-12-27T00:00:00Z"
"What to do: Open the finding in the GuardDuty console and follow the remediation for its type; ..."
```

## 🎯 Design Decisions

### 1. Readable messages, not raw JSON

The raw event JSON is several kilobytes and the useful part is buried. Every rule uses an input transformer (`RuleTargetInput.fromMultilineText`) so the first line says the severity and what happened, and the last line says what to do. The severity is the one this pattern assigns to the rule, not the service's own scale, so the reader can sort the inbox by it. GuardDuty's numeric severity is also included in the body.

### 2. A customer managed key, and an explicit topic policy statement for CloudWatch

EventBridge and CloudWatch alarms can publish to an encrypted topic only if they may use the key; the AWS managed key `alias/aws/sns` cannot be shared with them, so the topic uses a customer managed key whose policy allows `events.amazonaws.com` and `cloudwatch.amazonaws.com` (`kms:GenerateDataKey*`, `kms:Decrypt`, limited by `aws:SourceAccount`). The `SnsTopic` target also adds its own key statement for `events.amazonaws.com`, **without** that condition (seen with aws-cdk-lib 2.276.0), so for EventBridge the `aws:SourceAccount` limit has no effect on the key. `enforceSSL: true` creates a topic policy, which replaces the default policy: the EventBridge `SnsTopic` target adds its own `sns:Publish` statement for `events.amazonaws.com`, but nothing adds one for CloudWatch, so the dead-letter alarm would fail with `not authorized to perform: SNS:Publish`. The statement is added explicitly (the same fix as in [ecs-alb-composite-alarms](../ecs-alb-composite-alarms/)). `test/unit/notification-topic.test.ts` checks all three statements.

### 3. Dead-letter queue and an alarm on it

Each target retries for up to 24 hours (8 attempts) and then writes the event to an SQS queue (SQS-managed encryption, so EventBridge needs no key policy; CDK adds one `sqs:SendMessage` statement per rule, limited by `aws:SourceArn`). An alarm fires when the queue holds at least one message. If the key or topic policy breaks for EventBridge only, this alarm still reaches you through the topic. If the topic itself is gone, it cannot: look at the queue after any change to the key or topic, or point the alarm at a second channel.

### 4. A second stack in us-east-1

AWS Health events of global services (IAM, CloudFront, Route 53 and others) are delivered to the us-east-1 event bus only, and console sign-in events are recorded in the Region of the sign-in endpoint, which for the root user is usually us-east-1. A rule in ap-northeast-1 alone would never see them. The `global` stack deploys its own key, topic, DLQ and alarm in us-east-1, because an SNS target and an alarm action must be in the rule's Region, and only the Health and root sign-in rules. The root sign-in rule is deployed in both stacks so a sign-in through a Regional endpoint is also covered. Subscribe the same address to both topics.

### 5. Severity filters in the pattern, not in a Lambda function

GuardDuty severity is filtered with an EventBridge numeric match (`{ "numeric": [">=", 7] }`, synthesized from `events.Match.greaterThanOrEqual(7)`), Security Hub by label and workflow status. No Lambda function is needed, so there is no code, runtime or log group to maintain.

### 6. What is deliberately not notified

| Not notified | Why |
| --- | --- |
| Cost anomalies and budgets | Covered by [budgets-cost-anomaly-detection](../budgets-cost-anomaly-detection/) |
| Workload metrics (CPU, 5xx, unhealthy targets) | Per workload alarms, e.g. [ecs-alb-composite-alarms](../ecs-alb-composite-alarms/) |
| AWS Health `accountNotification` (off by default) | Numerous, rarely urgent, and already e-mailed to the account's contacts |
| Successful Backup jobs, `PARTIAL` composite jobs | Success is noise; add `PARTIAL` to the pattern if you back up composite resources |
| EC2 `pending` / `running` / `stopping` | Only the end states matter; disable the rule entirely (`ec2InstanceStates: undefined`) for Auto Scaling fleets |
| RDS categories other than failure / failover / low storage | Backup, configuration change and maintenance notices are informational; scheduled maintenance also arrives through AWS Health |
| GuardDuty findings below 7 | Review Low/Medium findings in the console; notifying them trains people to ignore the topic |
| Security Hub (off by default) | Needs Security Hub; when enabled, GuardDuty findings can also arrive through Security Hub, so expect duplicates for critical GuardDuty findings |
| IAM changes, CloudTrail API calls in general, AWS Config compliance | Belong to a security baseline with its own reviewers |

## 📊 Parameters

`parameters/dev-params.ts` → `opsNotification`:

| Parameter | Default (dev) | Meaning |
| --- | --- | --- |
| `notificationEmail` | unset | E-mail address subscribed to both topics |
| `globalRegionStack` | `true` | Deploy the us-east-1 stack (ignored when the home Region is us-east-1) |
| `health.issues` / `.scheduledChanges` / `.accountNotifications` | `true` / `true` / `false` | AWS Health categories |
| `backupJobFailures` | `true` | Backup, copy and restore jobs that did not complete |
| `acmCertificateExpiration` | `true` | ACM certificates approaching expiration |
| `ec2InstanceStates` | `['stopped', 'terminated']` | `undefined` disables the rule |
| `rdsEventCategories` | `['failure', 'failover', 'low storage']` | `undefined` disables the rule |
| `guardDutyMinSeverity` | `7` | `undefined` disables the rule |
| `securityHubCritical` | `false` | Needs Security Hub enabled |
| `rootSignIn` | `true` | Needs CloudTrail recording management events |

## 💰 Cost

Rough monthly estimate for ap-northeast-1 (plus us-east-1), with the default parameters. This is an estimate, check the pricing pages for your usage.

| Item | Calculation | USD/month |
| --- | --- | --- |
| KMS keys | 2 × $1.00 | 2.00 |
| CloudWatch alarms | 2 × $0.10 | 0.20 |
| EventBridge rules | AWS service events on the default bus are not charged | 0.00 |
| SNS, SQS | A few hundred notifications a month are within the free tier | ~0.00 |
| **Total** | | **about 2.2** |

## 📋 Prerequisites

- Node.js and npm, the AWS CLI, and a profile named `<project>-<env>`
- The account bootstrapped for CDK in the home Region **and in us-east-1** (when `globalRegionStack` is true)
- CloudTrail recording management events, for the root sign-in rule
- GuardDuty (and Security Hub, if enabled) turned on in the Region

## 🚀 Deploy

```bash
cd infrastructure
npm ci
cd workspaces/ops-notification-baseline
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

Set `notificationEmail` in `parameters/dev-params.ts` and confirm both subscription e-mails (one per Region).

### Trying it manually

Events with an `aws.*` source cannot be sent with `put-events`, so use the services themselves:

- **Event pattern**: `aws events test-event-pattern --event-pattern file://pattern.json --event file://sample-event.json` with a sample event from the service documentation.
- **GuardDuty**: `aws guardduty create-sample-findings --detector-id <id> --finding-types <type>` with a High severity type.
- **EC2**: stop a test instance.
- **Backup**: start an on-demand backup job with a role that lacks permissions on the resource; the job fails.
- **DLQ alarm**: in a test account, remove **both** `events.amazonaws.com` statements from the key policy (`AllowPublishFromevents` and the one without a `Sid` that CDK adds), trigger an event and watch the queue and the alarm.

## 📊 Observed results

| Test | Result |
| --- | --- |
| EC2 instance stopped, then terminated | One `[LOW]` message each, within seconds of the state change |
| Backup job with a role that lacks permissions | `[HIGH]` message about a minute after the failure, with the missing permission in the `Message` line |
| `test-event-pattern` with sample events | Matched: Health issue, root sign-in, GuardDuty severity 8, RDS failure, ACM expiration. Not matched: Health `accountNotification`, IAM user sign-in, GuardDuty severity 5 |
| Key policy without the EventBridge statement | The event was in the DLQ within 30 s (`NO_PERMISSIONS`, `kms:GenerateDataKey`); the DLQ alarm came about 2.5 minutes after the event, through the same topic |
| us-east-1 stack | Deployed and destroyed without errors |

- **Removing only `AllowPublishFromevents` changes nothing.** Notifications kept arriving, because the statement that CDK adds for the `SnsTopic` target still allows EventBridge. The DLQ test above needed both statements removed.
- **Not tested**: real Health, root sign-in, GuardDuty, RDS and ACM events (only the patterns were checked), delivery from the us-east-1 topic, and e-mail delivery. Notifications were read from an SQS queue subscribed to the topics.

## 🧪 Tests

```bash
npm test -w workspaces/ops-notification-baseline
```

| Test | What it checks |
| --- | --- |
| `test/unit/notification-topic.test.ts` | Key policy for EventBridge and CloudWatch, topic policy statements, subscription, DLQ and its alarm |
| `test/unit/event-rules.test.ts` | Rule list, every event pattern, input transformer, retry policy and DLQ on every target, optional rules |
| `test/unit/stage.test.ts` | us-east-1 stack contents, and that it is skipped when not needed |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions on both stacks with every optional rule enabled |
| `test/snapshot/snapshot.test.ts` | Templates and resource counts of both stacks |

## 🔧 Troubleshooting

| Symptom | What to check |
| --- | --- |
| Rule matched (`TriggeredRules` metric) but nothing arrived | `FailedInvocations` of the rule and the DLQ messages' `ERROR_CODE` / `ERROR_MESSAGE` attributes: a KMS error means the key policy, `AuthorizationError` the topic policy |
| Health events of IAM/CloudFront never arrive | They are delivered to us-east-1: check that the `-global` stack is deployed and its subscription is confirmed |
| A message line is empty | That field does not exist in this event (e.g. `statusMessage` on some Backup events) |

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

The KMS keys are scheduled for deletion (pending window) when the stacks are deleted.

## 📚 References

- [Monitoring AWS Health events with Amazon EventBridge](https://docs.aws.amazon.com/health/latest/ug/cloudwatch-events-health.html)
- [Amazon EventBridge events for AWS Backup](https://docs.aws.amazon.com/aws-backup/latest/devguide/eventbridge.html)
- [Amazon EventBridge support for ACM](https://docs.aws.amazon.com/acm/latest/userguide/cloudwatch-events.html)
- [Understanding Amazon GuardDuty findings](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_findings.html)
- [Amazon EventBridge content filtering (numeric matching)](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-pattern-operators.html)
- [Amazon EventBridge input transformation](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-transform-target-input.html)
- [Using dead-letter queues for EventBridge targets](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-rule-dlq.html)
