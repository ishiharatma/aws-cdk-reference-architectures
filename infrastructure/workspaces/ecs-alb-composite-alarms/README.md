# ECS + ALB Composite Alarms — One Notification per Failure, Not a Burst

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **Status: draft.** Unit, snapshot and cdk-nag tests pass and `cdk synth` succeeds. It has not been deployed yet, and the architecture diagram is still to be drawn.

Monitoring an ECS service with one alarm per metric (CPU high, unhealthy host, 5xx count…) floods the on-call with notifications when the service goes down: every alarm fires at once, and some keep firing for minutes after recovery. This pattern uses metric alarms only as **inputs** and lets **composite alarms** decide what to notify, so one failure sends one notification that says what kind of failure it is.

## 🏗️ Architecture Overview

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

### 6. ECS events cover what the ALB cannot see

A task that never starts never registers in the target group. The `ECS Service Action` WARN/ERROR events and `SERVICE_DEPLOYMENT_FAILED` say why (image pull, capacity, placement), with a DLQ for undeliverable events.

## 💰 Cost

Cost drivers (check the current prices on the AWS pricing pages; this draft has no measured estimate yet):

- ALB hours and LCUs, Fargate vCPU and memory for 2 tasks, and the public IPv4 addresses of the ALB and the tasks (the sample has no NAT gateway)
- CloudWatch: metric alarms (each metric in a metric-math alarm is charged), composite alarms, Container Insights
- KMS key, SNS, SQS, CloudWatch Logs (flow logs, container logs), S3 for ALB access logs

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

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```
