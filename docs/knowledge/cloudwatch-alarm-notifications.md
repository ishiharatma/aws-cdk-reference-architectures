# CloudWatch Alarm Notifications (SNS, Composite Alarms, ECS Events)

Measured while deploy-verifying `ecs-alb-composite-alarms`, `s3-event-stepfunctions-batch` and
`rds-automated-backup-replication` (ap-northeast-1, December 2026).

## `enforceSSL: true` on an SNS topic silently disables every CloudWatch alarm notification

**Symptom**: the stack is `CREATE_COMPLETE`, cdk-nag passes, alarms change state, and nothing arrives.

**Cause**: `new sns.Topic(..., { enforceSSL: true })` creates an `AWS::SNS::TopicPolicy` with a deny for non-TLS
publishing. An explicit policy replaces the SNS default policy, which is what allows alarms of the same account to
publish. `cloudwatch_actions.SnsAction` adds no statement to the topic policy, unlike `events_targets.SnsTopic`,
which grants `events.amazonaws.com`. A KMS key policy that allows CloudWatch does not help: the topic needs its own
allow.

**Confirmed**: `aws cloudwatch describe-alarm-history --alarm-name <name> --history-item-type Action` returned
`Failed to execute action ... CloudWatch Alarms is not authorized to perform: SNS:Publish on resource: ...` in the ECS and batch workspaces
(the RDS topic had the same policy); after adding the statement the same alarm returned `Successfully executed action`.

**Fix**: allow `sns:Publish` for `cloudwatch.amazonaws.com` with an `aws:SourceAccount` condition through
`topic.addToResourcePolicy`, and assert it in a unit test.

**How to verify any alarm**: `aws cloudwatch set-alarm-state --alarm-name <name> --state-value ALARM
--state-reason test`, then read the `Action` history. To count deliveries without e-mail, subscribe a temporary SQS
queue to the topic.

## A "2 minutes" ALB alarm notifies after about 4.5 minutes

`HealthyHostCount < 1` for 2 x 1 minute notified 4 min 37 s after the last target became unhealthy. The extra time is
the delivery delay of ALB metrics. Use a measured value for a detection objective.

## An alarm that fires on missing data is later than its evaluation periods

The per-AZ `HealthyHostCount` stops being emitted when an AZ has no target. An alarm on 10 x 1 minute with
`treatMissingData: breaching` fired 17 min 18 s after the last target left: the last real data point (healthy) kept it in
OK until it dropped out of the evaluation range, which is wider than the evaluation periods. `FILL(metric, 0)` turns the
gap into data points and was used for the suppression alarm; it was not measured for this case.

## Missing data as breaching means one false alarm when the stack is created

Alarms exist before the first data point. The `service-down` composite alarm was in ALARM for 3 minutes after stack
creation, and an alarm on a 15-minute scheduled check for 18 minutes. Both cleared by themselves.

## ECS: a broken image shows up in service action events, not in ALB metrics

With `minHealthyPercent: 100` the old tasks keep serving, so target metrics stay healthy.

| Elapsed since the deployment | Event |
| --- | --- |
| 1 min 42 s | `ECS Service Action` / `SERVICE_TASK_CONFIGURATION_FAILURE` (WARN/ERROR), repeated for every retry |
| 13 min 39 s | `ECS Deployment State Change` / `SERVICE_DEPLOYMENT_FAILED`, circuit breaker with 2 desired tasks (3 failures) |

Both carry `detail.reason`, e.g. `CannotPullContainerError: ... not found`. Put it in the input transformer, or the
notification only says that something failed.

## Reproducing failures for an ECS service behind an ALB

- **Full outage**: point the target group's health check at a missing path.
- **One unhealthy target**: `register-targets` with an unused IP address of the VPC.
- **AZ skew**: `update-service` with the subnet of one AZ and `--availability-zone-rebalancing DISABLED`.
- **Failed deployment**: register a task definition revision with a tag that does not exist.
