# ECS + ALB Composite Alarms — One Notification per Failure, Not a Burst

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-25. See [Observed results](#-observed-results).

Monitoring an ECS service with one alarm per metric (CPU high, unhealthy host, 5xx count…) floods the on-call with notifications when the service goes down: every alarm fires at once, and some keep firing for minutes after recovery. This pattern uses metric alarms only as **inputs** and lets **composite alarms** decide what to notify, so one failure sends one notification that says what kind of failure it is.

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
ALB (public)  ──>  Target group  ──>  ECS Fargate service (2 tasks across 2 AZs, Container Insights)

Input metric alarms (never notify)                     Composite alarms (notify ALARM and OK)
  no healthy target (missing = breaching)  ───────────>  service down          = any(no healthy) [AND scheduled up]
  unhealthy target                          ─┐
  recently no healthy target (FILL, 1 of N) ─┼────────>  partially degraded    = any(unhealthy) AND NOT recently down
  no healthy target in AZ x (per AZ)        ─┼────────>  AZ skew (per AZ)      = AZ x empty AND NOT recently down [AND scheduled up]
  ALB-generated 5xx (FILL)                  ─┘────────>  ELB 5xx               = ELB 5xx AND NOT recently down [AND scheduled up]
  scheduled up (DesiredTaskCount >= 1)      ── gate (only when a business-hours schedule is set)

Metric alarm that notifies directly:  target 5xx rate = IF(requests >= min, 100 * 5xx / requests, 0)
EventBridge -> SNS:  ECS service action WARN/ERROR (task start impeded, placement failure…), deployment failed
```

### Main components

| Component | Role |
| --- | --- |
| `ServiceHealthAlarmsConstruct` | Input alarms and composite alarms for one ECS service behind one or more target groups |
| `EcsEventNotificationsConstruct` | ECS service action and deployment failure events, which no ALB metric shows |
| `alarm-text.ts` | `<project>-<env>-<target>-<event>` alarm names and descriptions with condition, first response and runbook |
| `SampleEcsServiceConstruct` | The monitored workload: VPC, ALB, ECS Fargate service, optional business-hours schedule |
| SNS topic (KMS CMK) | Receives every notification. The key policy lets CloudWatch and EventBridge publish |

## 🎯 Design Decisions

### 1. Only composite alarms notify

The input alarms have no actions and say so in their description (`Notification: none`). The composite alarm states the kind of failure ("down", "partially degraded", "lost AZ redundancy"), so the responder knows where to start before opening the console.

### 2. "Recently down" suppresses the follow-on alarms, including after recovery

`FILL(HealthyHostCount, 0) < 1` with `datapointsToAlarm: 1` over the suppression window is ALARM if there was no healthy target at any minute within the window. Partial degradation, AZ skew and ELB 5xx are combined with `NOT recently down`, so they stay silent during an outage and for the window after it, when unhealthy targets and 5xx from the last minutes are still being counted.

### 3. Missing data means different things for different metrics

| Metric | Missing data | Why |
| --- | --- | --- |
| `HealthyHostCount` (service-down input) | breaching | With no registered target the metric is not emitted at all |
| `HealthyHostCount` per AZ | breaching | An AZ without tasks emits no data, it does not emit 0 |
| `HTTPCode_ELB_5XX_Count` | filled with 0 | Without 5xx there is no data point, and the alarm would otherwise keep the last value |
| `DesiredTaskCount` (scheduled-up gate) | not breaching | Container Insights stops emitting while the service is scaled to zero |

### 4. A 5xx rate, not a 5xx count, with a minimum request count

`IF(requests >= minimum, 100 * 5xx / requests, 0)` does not fire on 1 failure out of 2 requests at night, and does not miss 50 failures out of 100 at peak.

### 5. Business-hours services are gated by their own schedule

When `service.schedule` is set, the service scales to zero outside business hours and the service-down, AZ-skew and ELB-5xx notifications are AND-ed with "the desired task count has been 1 or more for N minutes". The gate is derived from the service itself, so it follows changes to the schedule without a second copy of the cron expressions in the alarms.

### 6. The topic policy must allow CloudWatch explicitly

`enforceSSL: true` on the topic creates a topic policy, and that policy replaces the SNS default policy, which is what lets alarms of the same account publish. Without an explicit `sns:Publish` for `cloudwatch.amazonaws.com`, the stack deploys and cdk-nag passes, but every notification fails. The KMS key policy alone is not enough. The stack adds the statement with an `aws:SourceAccount` condition.

### 7. ECS events cover what the ALB cannot see

A task that never starts never registers in the target group. The `ECS Service Action` WARN/ERROR events and `SERVICE_DEPLOYMENT_FAILED` say why (image pull, capacity, placement). The notification carries `detail.reason`, with a DLQ for undeliverable events.

## 📊 Observed results

Measured with the default thresholds. Notifications were counted in an SQS queue subscribed to the topic.

| Test | Result |
| --- | --- |
| Full outage (health check path broken for 8 minutes) | 3 input alarms went to ALARM, **2 notifications** arrived: `service-down` ALARM and OK |
| Time to notify the outage | 4 min 37 s after the last target became unhealthy (the rule needs 2 minutes; the rest is ALB metric delay) |
| After the outage | `recently-no-healthy-target` stayed in ALARM until about 17 minutes after recovery, with no follow-on notification |
| One unhealthy target among healthy ones | `partially-degraded` only, 5 min 57 s after the target was registered |
| All tasks in one AZ | `az-skew` of the empty AZ only, 17 min 18 s after its last target was gone |
| Deployment with an image that does not exist | `SERVICE_TASK_CONFIGURATION_FAILURE` with the `CannotPullContainerError` reason after 1 min 42 s; `SERVICE_DEPLOYMENT_FAILED` when the circuit breaker rolled back after 13 min 39 s |

- **`az-skew` is about 7 minutes later than `azSkewMinutes`.** An AZ without targets stops emitting the metric. CloudWatch keeps looking at older real data points for a while before it treats the gap as breaching.
- **The first deployment goes through a false `service-down`.** The alarms exist before the first `HealthyHostCount` data point, and missing data is breaching. It cleared after 3 minutes. Expect one ALARM and OK pair when you create the stack.
- **Not tested**: the business-hours schedule, the ELB 5xx composite alarm, and the target 5xx rate with real traffic (its notification was tested with `set-alarm-state`).

## 💰 Cost

ap-northeast-1, on-demand, 730 hours a month, with the default parameters:

| Item | Calculation | USD/month |
| --- | --- | --- |
| Fargate (x86, 2 tasks) | 2 × (0.25 vCPU × $0.05056 + 0.5 GB × $0.00553) × 730 | 22.49 |
| ALB | $0.0243 × 730 (plus $0.008 per LCU-hour) | 17.74 |
| Public IPv4 (2 ALB, 2 tasks) | 4 × $0.005 × 730 | 14.60 |
| Metric alarms | 8 alarm metrics × $0.10 | 0.80 |
| Composite alarms | 5 × $0.50 | 2.50 |
| Container Insights | 38 metrics × $0.30 | 11.40 |
| KMS key | 1 × $1.00 | 1.00 |
| **Total** | | **about 70.5** |

Logs, S3, SNS, SQS and LCUs depend on traffic and are not included. The monitoring itself is about $3.30 per service. Container Insights is needed only for the scheduled-up gate, so turn it off when you do not use a schedule. Running the sample costs about $0.08 per hour in compute, ALB and IPv4 charges.

## 📋 Prerequisites

- Node.js and npm, the AWS CLI, and a profile named `<project>-<env>`
- The account bootstrapped for CDK in the target Region

## 🚀 Deploy

```bash
cd infrastructure
npm ci
cd workspaces/ecs-alb-composite-alarms
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

Set `notificationEmail` in `parameters/dev-params.ts` to receive the notifications, and confirm the subscription e-mail.

## 🧪 Tests

```bash
npm test -w workspaces/ecs-alb-composite-alarms
```

| Test | What it checks |
| --- | --- |
| `test/unit/service-health-alarms.test.ts` | Which alarms notify, the composite rules (suppression and schedule gate), missing-data handling, the 5xx rate expression, parameter validation |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions with the default parameters and with the schedule enabled |
| `test/snapshot/snapshot.test.ts` | Template and resource counts |

## ⚙️ Customization

- **More than one target group** (e.g. public and internal ALBs): pass several entries in `targets`. "Service down" fires if any of them has no healthy target; "recently down" suppresses across all of them.
- **More services**: create one `ServiceHealthAlarmsConstruct` per service with its own `serviceId`.
- **Thresholds**: every value in `thresholds` is a sample. Tune them to each workload.

## 🔧 Troubleshooting

| Symptom | What to check |
| --- | --- |
| The alarm changes state but nothing arrives | `aws cloudwatch describe-alarm-history --alarm-name <name> --history-item-type Action`. `not authorized to perform: SNS:Publish` means the topic policy; a KMS error means the key policy |
| A notification is missing after an outage | `recently-no-healthy-target` is still in ALARM. Shorten `suppressAfterDownMinutes` if the window is too long |

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```
