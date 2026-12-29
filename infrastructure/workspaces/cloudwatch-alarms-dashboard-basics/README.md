# CloudWatch Alarms & Dashboard Basics — Metrics, Alarms, Logs and a Dashboard in One Small Stack

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 100](https://img.shields.io/badge/Level-100-green?style=flat-square)
![Services](https://img.shields.io/badge/Services-CloudWatch%20%7C%20CloudWatch%20Logs%20%7C%20SNS%20%7C%20KMS%20%7C%20Lambda-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

Most AWS services publish metrics to CloudWatch for free, but nothing tells you when they go wrong until you add alarms, and the alarm settings (period, evaluation periods, datapoints to alarm, missing data) decide whether you are woken up for nothing or not at all. This pattern builds one tiny Python Lambda function that publishes a custom metric and JSON logs, and puts on it every basic CloudWatch building block, one of each kind.

In this pattern, you learn:

- How an alarm decides: **period**, **evaluationPeriods**, **datapointsToAlarm** ("M out of N")
- The four **treatMissingData** choices, and which one fits which alarm
- **Static threshold**, **metric math** (error rate %), and **anomaly detection** alarms
- How to create **custom metrics** without `PutMetricData`: **Embedded Metric Format** and **log metric filters**
- How to send **ALARM and OK** notifications to an **encrypted SNS topic** (and why the AWS managed key does not work)
- How to save a **Logs Insights query** and build a **dashboard** with graph, single value, alarm status and log query widgets

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
  EventBridge rule (rate 1 minute)
        │
        ▼
  Lambda function (python3.15, arm64) ── stdout: JSON lines ──> Log group /aws/lambda/<project>-<env>-cw-sample (14 days)
        │                                                          │                │
        │ AWS/Lambda metrics                    EMF document ───────┘                │ metric filter { $.level = "ERROR" }
        │ (Invocations, Errors, Duration)       => custom metric OrdersProcessed      │ => custom metric ErrorLogLines
        ▼                                          ▼                                 ▼
  ┌─────────────────────────────────── CloudWatch alarms (5-min period, 2 of 3) ─────────────────────────────────┐
  │ errors            Sum(Errors) >= 5                               missing data: notBreaching                   │
  │ error-rate        IF(inv > 0, 100*errors/inv, 0) >= 20 %         missing data: notBreaching   (metric math)   │
  │ duration-anomaly  Avg(Duration) > ANOMALY_DETECTION_BAND(m0, 2)  missing data: ignore         (anomaly)       │
  │ error-log-lines   Sum(ErrorLogLines) >= 5                        missing data: notBreaching   (metric filter) │
  │ no-orders         Sum(OrdersProcessed) < 1                       missing data: breaching      (heartbeat)     │
  └──────────────────────────────────────────────┬───────────────────────────────────────────────────────────────┘
                                                 │ ALARM and OK actions
                                                 ▼
                          SNS topic (KMS CMK, SSL only) ──> e-mail (optional)

  Logs Insights query definition "<project>-<env>/cw-basics/recent-errors"
  Dashboard "<project>-<env>-cw-basics": text | alarm status | graphs (+ anomaly band) | single values | log query table
```

### Main components

| Component | Role |
| --- | --- |
| `Function` | Sample workload. Writes an EMF document and JSON log lines; fails on purpose in `sampleErrorPercent` % of invocations; async retries set to 0 so each scheduled call counts once |
| `SampleTrafficRule` | EventBridge rule that invokes the function every minute, so the metrics always have data |
| `LogGroup` | The function's own log group, 14-day retention |
| `ErrorLogLinesFilter` | Metric filter: one `ErrorLogLines` data point per ERROR log line (default value 0) |
| 5 `Alarm`s | Static, metric math, anomaly detection, metric filter and heartbeat alarms, each with ALARM and OK actions |
| `AlarmTopic` + `AlarmTopicKey` | SNS topic encrypted with a customer managed KMS key that CloudWatch may use |
| `ErrorLogQuery` | Saved Logs Insights query (shows up under "Saved queries" in the console) |
| `Dashboard` | One dashboard with the five widget types used most |

## 🎯 Design Decisions

### 1. Period, evaluationPeriods, datapointsToAlarm: "M out of N"

An alarm evaluates one data point per **period** (here 5 minutes). It looks at the most recent **N = evaluationPeriods** data points and goes to `ALARM` when **M = datapointsToAlarm** of them breach the threshold. This pattern uses **2 out of 3**:

| Setting | Effect |
| --- | --- |
| 1 out of 1 | Fastest, but one bad 5-minute period pages you (noisy) |
| 3 out of 3 | Quiet, but needs 15 minutes of continuous breach and one good period resets it |
| **2 out of 3** | Tolerates one spike, still alarms within 10–15 minutes on a real problem |

Time to alarm is roughly `period × M` at best and `period × N` at worst. The window is validated at synth time (`datapointsToAlarm` must be between 1 and `evaluationPeriods`). All alarms share the same window so they can be compared, which is easier to learn from; in practice give each alarm its own.

### 2. treatMissingData is chosen per alarm

"Missing" means the metric has no data point in a period. What that means depends on the metric, so each alarm sets it explicitly:

| Value | Missing data counts as | Used here for |
| --- | --- | --- |
| `notBreaching` | good | `errors`, `error-rate`, `error-log-lines`: no invocation means no error |
| `breaching` | bad | `no-orders`: the heartbeat; no data **is** the problem (the job stopped) |
| `ignore` | nothing, the alarm keeps its current state | `duration-anomaly`: when idle, there is no duration to judge |
| `missing` (default) | nothing; the alarm goes to `INSUFFICIENT_DATA` when all N are missing | not used: an alarm stuck in `INSUFFICIENT_DATA` sends no ALARM or OK action |

Lambda metrics such as `Errors` are only published when the function runs, so the default (`missing`) would leave an idle function's alarm in `INSUFFICIENT_DATA`, which looks like "not working" on a dashboard.

### 3. Error count and error rate: a static alarm and a metric math alarm

`errors` alarms on an absolute number (`Sum(Errors) >= 5`). That threshold is wrong at both ends: 5 errors are a lot at 10 invocations and nothing at 100,000. `error-rate` divides with metric math: `IF(invocations > 0, 100 * errors / invocations, 0)`. The `IF()` avoids a division by zero when the function is idle. In the template the two input metrics have `ReturnData: false` and only the expression returns data, which is what the alarm evaluates.

### 4. Anomaly detection when "normal" is not a fixed number

Duration depends on the code and the input, so a fixed threshold is a guess. `AnomalyDetectionAlarm` lets CloudWatch learn the expected band from the metric's history and alarms only when the average duration is **above** the band (`GreaterThanUpperThreshold`; faster than usual is not a problem). In the template it renders `ThresholdMetricId` pointing at `ANOMALY_DETECTION_BAND(m0, 2)` instead of a `Threshold`, and there is no separate `AWS::CloudWatch::AnomalyDetector` resource: the model is created for the alarm. The model needs history before the band is useful, so expect the alarm to be unreliable for the first hours to days after deployment. The band width (`durationAnomalyBandWidth`, standard deviations) is a parameter; 2 is the console default.

### 5. Custom metrics without PutMetricData: EMF and metric filters

- **Embedded Metric Format**: the function prints a JSON document with an `_aws.CloudWatchMetrics` section. CloudWatch Logs extracts `OrdersProcessed` (dimension `Service=orders`) from the log line. The function needs no `cloudwatch:PutMetricData` permission and makes no extra API call; the execution role may only write to its log group (checked by a unit test).
- **Metric filter**: `{ $.level = "ERROR" }` on the log group turns each ERROR line into a data point of `ErrorLogLines`. `defaultValue: 0` publishes 0 for log events that do not match, so the metric has data whenever the function logs. A metric filter only sees logs ingested after it is created; it does not backfill.

The function writes its own JSON lines (`print(json.dumps(...))`) and keeps Lambda's default text log format, so each line reaches CloudWatch Logs as it was printed.

### 6. A heartbeat alarm: alarm on silence

The `no-orders` alarm checks the custom metric `OrdersProcessed < 1` with `treatMissingData: breaching`. If the schedule is disabled or the function stops reporting, data stops and the alarm fires. This is the only alarm here that catches "nothing happens", which none of the error alarms can see. It is slow, though: CloudWatch also looks at data points older than the 15-minute window before it counts periods as missing, so ALARM came about 20 minutes after the traffic stopped.

### 7. Notify on ALARM **and** OK, through an encrypted topic

Every alarm has the topic as both `AlarmActions` and `OKActions`, so the person who got the alarm also learns when it recovered. The topic is encrypted with a **customer managed key**: CloudWatch alarms cannot publish to a topic encrypted with the AWS managed key `alias/aws/sns`, because that key policy cannot be changed to allow `cloudwatch.amazonaws.com`. The CMK's key policy allows `kms:Decrypt` and `kms:GenerateDataKey*` to CloudWatch with `aws:SourceAccount`. `enforceSSL: true` creates a topic policy, and with it the default policy that allowed the account's alarms to publish is gone, so the stack adds an explicit `sns:Publish` statement for `cloudwatch.amazonaws.com` (also with `aws:SourceAccount`).

### 8. Saved Logs Insights query and a dashboard

A `QueryDefinition` saves the "recent errors" query for the log group, so anyone opening Logs Insights finds it under saved queries instead of retyping it. The dashboard puts the widgets you use most on one page:

| Widget | Shows |
| --- | --- |
| `TextWidget` | What the dashboard is for |
| `AlarmStatusWidget` | The state of the five alarms |
| `GraphWidget` | Invocations and errors (left axis), error rate with its threshold (right axis); duration with its anomaly band |
| `SingleValueWidget` | `OrdersProcessed` and `ErrorLogLines` over the selected time range (`setPeriodToTimeRange`) |
| `LogQueryWidget` | The same Logs Insights query as a table |

The dashboard is defined in code, so a change in the console is overwritten by the next deployment.

## ⚙️ Parameters

`parameters/dev-params.ts` (`cloudWatchBasics`):

| Parameter | Default | Description |
| --- | --- | --- |
| `metricNamespace` | `Example/CloudWatchBasics` | Namespace of both custom metrics |
| `logRetentionDays` | 14 | A value CloudWatch Logs accepts |
| `sampleErrorPercent` | 10 | 0–100; percentage of invocations that fail on purpose |
| `alarms.window.periodMinutes` | 5 | Period |
| `alarms.window.evaluationPeriods` | 3 | N |
| `alarms.window.datapointsToAlarm` | 2 | M (1 ≤ M ≤ N) |
| `alarms.errorsThreshold` | 5 | Errors per period |
| `alarms.errorRatePercentThreshold` | 20 | % |
| `alarms.durationAnomalyBandWidth` | 2 | Standard deviations |
| `alarms.errorLogLinesThreshold` | 5 | ERROR lines per period |
| `alarms.notificationEmail` | unset | E-mail subscribed to the topic |

The schedule gives 5 invocations per 5-minute period, and one error among 5 is already 20 %, so with the default 10 % sample errors `error-rate` fires often while `errors` (5 per period) and `error-log-lines` stay OK. That is on purpose: a rate on very low traffic is noisy, and real systems usually combine it with a minimum number of invocations (for example `IF(invocations >= 50, ...)`). Set `sampleErrorPercent` to 0 to watch the alarms go back to OK, or to 100 to make every error alarm fire.

## 💰 Cost

Rough monthly estimate for ap-northeast-1 (an estimate; check the CloudWatch pricing page, the free tier covers part of it):

| Item | Calculation | USD/month |
| --- | --- | --- |
| Standard alarms | `errors`, `error-log-lines`, `no-orders`: 3 × $0.10 | 0.30 |
| Metric math alarm | charged per metric in the alarm: 2 × $0.10 | 0.20 |
| Anomaly detection alarm | charged as 3 metrics (the metric and the band's upper and lower bounds): 3 × $0.10 | 0.30 |
| Custom metrics | `OrdersProcessed`, `ErrorLogLines`: 2 × $0.30 | 0.60 |
| Dashboard | $3.00 per dashboard beyond the first 3 in the account | 0–3.00 |
| KMS key | $1.00 per key | 1.00 |
| Lambda | about 43,000 invocations × 0.2 s × 128 MB | within the free tier |
| CloudWatch Logs | ingestion about $0.76/GB, a few MB here; Logs Insights about $0.0076/GB scanned | < 0.05 |
| **Total** | | **about 2.50–5.50** |

Costs to watch in real systems: every unique combination of metric name and dimensions is a separate custom metric, so a dimension like `orderId` in EMF creates one metric per order. Keep dimensions low-cardinality and put IDs in the log line instead (as `orderId` is here). High-resolution alarms (10/30-second periods) cost $0.30 each.

## 📋 Prerequisites

- Node.js and npm, the AWS CLI v2, and a profile named `<project>-<env>`
- The account bootstrapped for CDK in the target Region

## 🚀 Deploy

```bash
cd infrastructure
npm ci
cd workspaces/cloudwatch-alarms-dashboard-basics
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

## 🔍 Try it manually

```bash
export AWS_PROFILE=<project>-dev
FN=<project>-dev-cw-sample

# 1. The alarms and their states (wait 15-20 minutes after deploying for the first data)
aws cloudwatch describe-alarms --alarm-name-prefix $FN \
  --query "MetricAlarms[].[AlarmName,StateValue]" --output table

# 2. The EMF custom metric
aws cloudwatch list-metrics --namespace Example/CloudWatchBasics

# 3. Run the saved query (or open Logs Insights > Saved queries in the console)
QID=$(aws logs start-query --log-group-name /aws/lambda/$FN \
  --start-time $(( $(date +%s) - 3600 )) --end-time $(date +%s) \
  --query-string 'fields @timestamp, level, message, orderId | filter level = "ERROR" | sort @timestamp desc | limit 50' \
  --query queryId --output text)
sleep 5 && aws logs get-query-results --query-id $QID

# 4. See the heartbeat alarm fire: stop the sample traffic, wait about 20 minutes, then start it again
aws events disable-rule --name <project>-dev-cw-sample-traffic
aws events enable-rule  --name <project>-dev-cw-sample-traffic

# 5. Test the notification path without waiting for real data
aws cloudwatch set-alarm-state --alarm-name $FN-errors --state-value ALARM --state-reason "Manual test"
```

Open the dashboard `<project>-dev-cw-basics` in the CloudWatch console.

## 📊 Observed results

| Test | Result |
| --- | --- |
| Sample traffic | 60 extra invocations gave 10 failures at `sampleErrorPercent: 10` |
| EMF metric and metric filter | `OrdersProcessed` (`Service=orders`) and `ErrorLogLines` appeared without any `PutMetricData` permission |
| Saved query | Returned the ERROR lines with `level`, `message` and `orderId` |
| `set-alarm-state` on `errors` | The alarm published to the encrypted topic |
| Heartbeat alarm after the deployment | ALARM within a minute of being created, OK about 6 minutes later |
| Heartbeat alarm after disabling the traffic rule | ALARM 20 minutes after the traffic stopped; published to the topic |
| `duration-anomaly` | Still `INSUFFICIENT_DATA` after 28 minutes |

- **The heartbeat alarm fires once on every new deployment.** It exists before the first data point, and missing data is breaching. Expect one ALARM and OK pair.
- **Not tested**: the anomaly detection alarm (the model needs more history), `errors` and `error-rate` crossing their thresholds with real failures, and e-mail delivery.

## 🧪 Tests

```bash
npm test -w workspaces/cloudwatch-alarms-dashboard-basics
```

| Test | What it checks |
| --- | --- |
| `test/unit/cloudwatch-alarms-dashboard-basics.test.ts` | Function and log group, no PutMetricData permission, schedule, each alarm's statistic, window, threshold and missing data policy, the math expression, the anomaly detection band, the metric filter, ALARM/OK actions, CMK and topic policy, saved query, dashboard widget types, synth-time validation |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions, with a reason for every suppression |
| `test/snapshot/snapshot.test.ts` | Template and resource counts |

### cdk-nag suppressions

| Rule | Resource | Reason |
| --- | --- | --- |
| AwsSolutions-IAM5 | Execution role policy | The log group ARN ends with `:*` so it covers the log streams Lambda creates |

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

The log group is deleted with the stack. The KMS key is scheduled for deletion (7-day waiting period). Custom metrics cannot be deleted; they stop costing money and expire once no new data is published.

## 📚 References

- [Using Amazon CloudWatch alarms](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/AlarmThatSendsEmail.html)
- [Configuring how CloudWatch alarms treat missing data](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/alarms-and-missing-data.html)
- [Using CloudWatch anomaly detection](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Anomaly_Detection.html)
- [Using metric math](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/using-metric-math.html)
- [Embedded metric format specification](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format_Specification.html)
- [Creating metrics from log events using filters](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/MonitoringLogData.html)
- [Analyzing log data with CloudWatch Logs Insights](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/AnalyzingLogData.html)
- [Amazon CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/)
- [AWS CDK `aws-cloudwatch` module](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_cloudwatch-readme.html)
