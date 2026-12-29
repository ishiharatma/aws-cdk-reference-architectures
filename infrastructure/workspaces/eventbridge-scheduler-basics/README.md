# EventBridge Scheduler Basics — cron in Your Time Zone, One-Time Schedules, Retries and DLQ

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-EventBridge_Scheduler-purple?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

## Introduction

This pattern shows how to run scheduled work with **Amazon EventBridge Scheduler** and the CDK L2 constructs `aws-cdk-lib/aws-scheduler` and `aws-cdk-lib/aws-scheduler-targets`:

- a **cron** schedule evaluated in **Asia/Tokyo** (no more converting 09:00 JST to `cron(0 0 ...)` UTC)
- a **rate** schedule and a **one-time `at()`** schedule
- a **schedule group** that holds every schedule of the stack
- a **flexible time window**, a **retry policy** and an **SQS dead-letter queue**
- a **templated target without Lambda** (SNS publish) and a **universal target** (`ec2:stopInstances`) that calls an AWS API directly
- **alarms** on the dead-letter queue depth, on the Lambda failure queue and on "could not even write to the DLQ"

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
                       Schedule group: <project>-<env>-schedules
 ┌──────────────────────────────────────────────────────────────────────────────────────┐
 │ daily-report   cron(0 9 ? * MON-FRI *)  Asia/Tokyo  window 15 min  retry 3 / 1 h ──┐   │
 │ heartbeat      rate(30 minutes)                     window OFF     retry 2 / 5 min ─┤   │
 │ one-time       at(2027-01-15T10:00:00)  Asia/Tokyo  (optional)     default retry ─┐ │   │
 │ stop-instances cron(0 21 ? * MON-FRI *) Asia/Tokyo  (optional)     retry 3 / 1 h ┐│ │   │
 └──────────────────────────────────────────────────────────────────────────────│─│─│───┘
                                                                                 │ │ │
        Universal target  arn:aws:scheduler:::aws-sdk:ec2:stopInstances  <──────┘ │ │
          (role: ec2:StopInstances only on instances tagged AutoStop=true)         │ │
        SNS topic (KMS)  <─────────────────────────────────────────────────────────┘ │
        Lambda "scheduled-job"  <────────────────────────────────────────────────────┘
          └─ on failure (after 2 Lambda retries) ──> SQS job-failure queue

 Every target: undeliverable after its retry policy ──> SQS schedule-dlq
 CloudWatch alarms ──> SNS topic:
   schedule-dlq depth >= 1 · job-failure depth >= 1 · InvocationsFailedToBeSentToDeadLetterCount >= 1
```

### Main components

| Component | Purpose |
| --- | --- |
| `ScheduleGroup` | Groups the schedules: one place for tags and per-group metrics, and the `aws:SourceArn` the scheduler roles trust |
| `DailyReportSchedule` | `ScheduleExpression.cron({ hour: '9', weekDay: 'MON-FRI', timeZone })` → Lambda, `TimeWindow.flexible(15 min)` |
| `HeartbeatSchedule` | `ScheduleExpression.rate(30 min)` → the same Lambda, short retry policy |
| `OneTimeReminderSchedule` (optional) | `ScheduleExpression.at()` → `SnsPublish` (no Lambda) |
| `StopInstancesSchedule` (optional) | `Universal({ service: 'ec2', action: 'stopInstances' })` (no Lambda) |
| `ScheduleDeadLetterQueue` | SQS (SSE-SQS) dead-letter queue shared by every target |
| `JobFunction` + `JobFailureQueue` | Sample Python job; Lambda's on-failure destination for errors raised inside the function |
| `NotificationTopic` | SNS topic (customer managed KMS key) for the reminder and the alarms |
| 3 CloudWatch alarms | DLQ depth, job failure queue depth, failed-to-send-to-DLQ |

## 🎯 Design Decisions

### 1. Why EventBridge Scheduler instead of an EventBridge rule

| | EventBridge rule (`events.Rule` + `Schedule.cron`) | EventBridge Scheduler (`scheduler.Schedule`) |
| --- | --- | --- |
| Time zone | cron is always **UTC**; you convert by hand and DST is your problem | `ScheduleExpressionTimezone` (IANA name); DST handled by the service |
| One-time schedule | not supported | `at(yyyy-mm-ddThh:mm:ss)` |
| Start / end date | not supported | `start` / `end` on the schedule |
| Jitter | not supported | flexible time window (1–1440 minutes) |
| Targets | the rule's target types (up to 5 per rule) | templated targets plus **universal targets** (almost any AWS API action), 1 per schedule |
| Permission to invoke | Lambda: a resource-based policy (`AWS::Lambda::Permission`) | always an **IAM role** that Scheduler assumes; no Lambda permission is added (see the synthesized template) |
| Input | input / input transformer | static input with **context attributes** (`<aws.scheduler.scheduled-time>`, `execution-id`, `attempt-number`) |
| Retry and DLQ | per target (`RetryPolicy`, `DeadLetterConfig`) | per schedule target (`RetryPolicy`, `DeadLetterConfig`) |
| Scale | rules are counted per event bus | built for very large numbers of schedules (check Service Quotas) |

Both support a per-target retry policy and DLQ, so that is not the reason to switch. The reasons are the time zone, `at()`, the flexible window, universal targets and the fact that a schedule is one resource with one target. Keep a rule when you react to **events** (that is what rules are for), or when one tick must fan out to several targets.

### 2. Pass local wall-clock times to `at()` — the `Date` pitfall

`ScheduleExpression.at(date, timeZone)` writes `date.toISOString()` (the **UTC** wall clock) and then labels it with `timeZone`. So

```ts
ScheduleExpression.at(new Date('2027-01-15T10:00:00+09:00'), TimeZone.ASIA_TOKYO)
// => at(2027-01-15T01:00:00) in Asia/Tokyo  -> fires at 01:00 JST, nine hours early
```

This is pinned by the unit test `ScheduleExpression.at() labels the UTC wall clock with the time zone`. The stack takes the time as a **local wall clock string without offset** (`2027-01-15T10:00:00`), rejects a value with an offset, and parses it as if it were UTC so the digits reach CloudFormation unchanged: `at(2027-01-15T10:00:00)` + `Asia/Tokyo`. Alternatively, pass the real instant with the default `Etc/UTC`.

A one-time schedule stays in the account after it has run. Set it again (or remove it from the parameters) after it fired; deploying an `at()` in the past is not useful.

### 3. Choose the retry policy per schedule — the defaults are 185 attempts and 24 hours

When you set nothing, the target is rendered with `MaximumRetryAttempts: 185` and `MaximumEventAgeInSeconds: 86400` (see the one-time reminder in the template). That is fine for "must happen eventually", wrong for a heartbeat or a 09:00 report that is useless at 15:00.

| Schedule | Retry | Max event age | Why |
| --- | --- | --- | --- |
| daily-report | 3 | 1 hour | A late report is still useful for a short while |
| heartbeat | 2 | 5 minutes | The next tick comes anyway |
| stop-instances | 3 | 1 hour | Stopping at 22:00 is still worth it, at 09:00 the next day it is not |
| one-time reminder | default (185) | default (24 hours) | Shows the defaults |

After the retries, the event goes to the **dead-letter queue** with the error in the message attributes. Scheduler writes to the queue with the target's role, so CDK adds `sqs:SendMessage` on the queue to each role; the queue uses SSE-SQS so no KMS permission is needed (with a customer managed key the roles would also need `kms:GenerateDataKey`/`kms:Decrypt`).

### 4. Two kinds of failure, two queues

The Scheduler retry policy and DLQ cover **delivering** the event to the target: throttling, a missing permission, a deleted function. An exception raised **inside** the Lambda function after it was invoked is not a Scheduler delivery failure; it is handled by Lambda's asynchronous invocation settings. So the function has its own `retryAttempts: 2` and an **on-failure destination** (`JobFailureQueue`). Verify this split in the deploy test below by invoking the function with `{"fail": true}`.

### 5. Flexible time window when the exact minute does not matter

`TimeWindow.flexible(15 min)` lets Scheduler start the daily report anywhere between 09:00 and 09:15. Many teams schedule at 09:00 sharp; a window spreads the load on the downstream API. Use `TimeWindow.off()` (the default) when the exact time matters, as for the heartbeat and the stop.

### 6. Universal target: call the API directly and scope the role yourself

`Universal({ service: 'ec2', action: 'stopInstances' })` becomes the target ARN `arn:aws:scheduler:::aws-sdk:ec2:stopInstances`. The input is the API request itself with the SDK's PascalCase names (`{"InstanceIds": [...]}`). No Lambda, no code to patch.

Without `policyStatements`, CDK grants `ec2:StopInstances` on `*` and adds a warning. Here the statement is limited to `instance/*` **with `aws:ResourceTag/AutoStop = true`**, so an instance ID added to the list by mistake cannot be stopped unless it carries the tag. Note that `StopInstances` takes instance IDs; it does not select instances by tag. To stop "everything tagged X", target an SSM Automation runbook or a small Lambda instead.

Read-only actions (`describe*`, `get*`, `list*`, …) are rejected by the construct at synth time, because Scheduler does not support them as universal targets.

### 7. Roles: one per target, trusting only this account and this group

`aws-scheduler-targets` creates a role per target ARN (`SchedulerRoleForTarget-<hash>`), shared by schedules with the same target (daily-report and heartbeat share the Lambda role). The trust policy allows `scheduler.amazonaws.com` only with `aws:SourceAccount` = this account and `aws:SourceArn` = **the schedule group ARN** — another reason to put schedules in a named group. `SnsPublish` also grants `kms:Decrypt`/`kms:GenerateDataKey*` on the topic key, so the encrypted topic works without extra code.

### 8. Alarms that catch silent failures

- `schedule-dlq-depth`: at least one undeliverable event (ALARM and OK are both notified).
- `job-failure-depth`: the function itself failed after its retries.
- `schedule-dlq-delivery-failed`: `InvocationsFailedToBeSentToDeadLetterCount` for the group. If Scheduler cannot write to the DLQ (queue policy, KMS), the event is lost and the DLQ depth alarm stays quiet.

The schedules reference the group by its **literal name** (`GroupName: <project>-<env>-schedules`), not by `Ref`, so the stack adds an explicit `DependsOn` from each schedule to the group.

## ⚙️ Parameters

`parameters/dev-params.ts`:

| Parameter | Default | Description |
| --- | --- | --- |
| `timeZone` | `Asia/Tokyo` | IANA time zone of the cron and `at()` schedules |
| `dailyReport.hour` / `minute` / `weekDay` | `9` / `0` / `MON-FRI` | Daily report time |
| `dailyReport.flexibleWindowMinutes` | `15` | `0` turns the window off |
| `dailyReport.retryAttempts` / `maxEventAgeMinutes` | `3` / `60` | Retry policy (0–185 / 1–1440) |
| `heartbeat.rateMinutes` / `enabled` | `30` / `true` | Rate schedule; `false` creates it disabled |
| `oneTimeReminder` | commented out | `{ at: 'YYYY-MM-DDThh:mm:ss', message }`, local time, no offset, in the future |
| `stopInstances` | commented out | `{ hour, minute, weekDay, instanceIds, tagKey, tagValue }` |
| `notificationEmail` | commented out | Subscribed to the topic (confirm the e-mail) |

## 💰 Cost (estimate)

Rough monthly estimate for ap-northeast-1 with the default parameters. **This is an estimate; check the pricing pages.**

| Item | Estimate |
| --- | --- |
| EventBridge Scheduler (~1,500 invocations) | $0 (inside the monthly free tier of invocations) |
| Lambda (~1,500 invocations, 128 MB, < 1 s) | ~$0 |
| KMS customer managed key | ~$1.00 |
| CloudWatch alarms (3 standard) | ~$0.30 |
| SQS, SNS, CloudWatch Logs | < $0.10 |
| **Total** | **~$1.5 / month** |

## 📋 Prerequisites

- Node.js 24, AWS CDK bootstrapped account (`npm run bootstrap`)
- For `stopInstances`: an instance with the tag `AutoStop=true`

## 🚀 Deploy and verify

```bash
cd infrastructure
npm ci
cd workspaces/eventbridge-scheduler-basics
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

Things to check after deploying:

```bash
# The schedules and their time zone
aws scheduler list-schedules --group-name ${PROJECT}-${ENV}-schedules
aws scheduler get-schedule --group-name ${PROJECT}-${ENV}-schedules --name ${PROJECT}-${ENV}-daily-report

# The heartbeat reaches the function (context attributes are replaced)
aws logs tail /aws/lambda/${PROJECT}-${ENV}-scheduled-job --since 1h

# Function failure -> job-failure queue (expect a message after the 2 Lambda retries, a few minutes)
aws lambda invoke --function-name ${PROJECT}-${ENV}-scheduled-job --invocation-type Event \
  --cli-binary-format raw-in-base64-out --payload '{"fail": true}' /dev/null

# Delivery failure -> schedule DLQ: e.g. temporarily detach the policy of the heartbeat's role,
# wait for the next tick plus 5 minutes, then
aws sqs receive-message --queue-url <DeadLetterQueueUrl> --message-attribute-names All
```

## 📊 Observed results

| Test | Result |
| --- | --- |
| Heartbeat | The function received `scheduledTime` with the context attribute replaced; the first run came right after the schedule was created |
| One-time reminder at a local time | Arrived 12 s after the set time in `Asia/Tokyo` |
| `stop-instances` on a tagged instance | The instance was stopped within about 30 s of the set time, without Lambda |
| Function failure (`{"fail": true}`) | `job-failure` queue with `RetriesExhausted` after 3 attempts; the alarm published to the topic |
| Heartbeat role without `lambda:InvokeFunction` | Schedule DLQ with `ERROR_CODE: AccessDeniedException` and `RETRY_ATTEMPTS: 0`; the alarm published to the topic |

- **A permission error is not retried.** The event went to the DLQ at once, although the policy allows 2 retries.
- **A finished one-time schedule stays `ENABLED`.** It was still listed after it had fired, because `ActionAfterCompletion` is `NONE`.
- For this test the heartbeat ran every minute and the two optional schedules were turned on.
- **Not tested**: the daily report at 09:00 and its flexible window, a stop request for an instance without the tag, and the `schedule-dlq-delivery-failed` alarm.

## 🧪 Tests

```bash
npm test -w workspaces/eventbridge-scheduler-basics
```

| Test | What it checks |
| --- | --- |
| `test/unit/schedules.test.ts` | cron + time zone, flexible window, retry policies (incl. defaults 185 / 86400), context attributes, `at()` wall clock and its pitfall, universal target ARN and input, optional schedules, group `DependsOn` |
| `test/unit/iam-and-alarms.test.ts` | Role trust (`aws:SourceAccount` / `aws:SourceArn`), tag-scoped `ec2:StopInstances`, KMS grant for SNS, SSE-SQS, Lambda on-failure destination, the 3 alarms |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions with all schedules and with the minimal set |
| `test/snapshot/snapshot.test.ts` | Template and resource counts |

## 🔧 Troubleshooting

| Symptom | What to check |
| --- | --- |
| The schedule runs 9 hours off | `ScheduleExpressionTimezone` of the schedule; for `at()`, see design decision 2 |
| Messages in the DLQ | The message attributes carry the error code and message; usually a missing permission or a throttled target |
| The schedule fires but the instance does not stop | The instance lacks the `AutoStop=true` tag (the role is denied); the error is in the DLQ message |

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

The schedule group is deleted with the stack (`RemovalPolicy.DESTROY`), and the schedules in it with it.

## 📚 References

- [What is Amazon EventBridge Scheduler?](https://docs.aws.amazon.com/scheduler/latest/UserGuide/what-is-scheduler.html)
- [Schedule types on EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html)
- [Managing targets (templated and universal targets)](https://docs.aws.amazon.com/scheduler/latest/UserGuide/managing-targets.html)
- [Configuring a dead-letter queue for EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/configuring-schedule-dlq.html)
- [aws-cdk-lib.aws_scheduler module](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_scheduler-readme.html)
- [aws-cdk-lib.aws_scheduler_targets module](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_scheduler_targets-readme.html)
- [Amazon EventBridge pricing](https://aws.amazon.com/eventbridge/pricing/)
