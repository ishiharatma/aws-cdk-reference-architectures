# Lambda Basics — Your First Lambda Function, Done Right

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 100](https://img.shields.io/badge/Level-100-green?style=flat-square)
![Services](https://img.shields.io/badge/Services-Lambda%20%7C%20CloudWatch%20%7C%20SQS%20%7C%20SNS-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

`new lambda.Function(...)` with three properties works, but it leaves several things to chance: logs that never expire, a role that may write to any log group, callers that always hit `$LATEST`, async events that disappear after two retries, and no alarm. This pattern builds one small Python function and adds, one by one, the settings a function needs before anyone depends on it.

In this pattern, you learn:

- Why a function should have its **own log group** and **own execution role**
- What **versions and aliases** are, and why callers should use the `live` alias
- How to expose a function over HTTPS with a **Function URL** protected by **IAM auth**
- The difference between **synchronous and asynchronous invocation**, and where failed async events go
- Which **CloudWatch alarms** every function should have

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
                      SigV4-signed HTTPS (IAM auth)
  caller ───────────────────────────────────────────>  Function URL (qualifier: live)
                                                              │
  aws lambda invoke --qualifier live                          ▼
  (sync: RequestResponse) ─────────────────────────>  Alias "live" ──> Version N ──> Function (python3.13, arm64)
  (async: Event) ──> Lambda internal queue ─────────>        │                          │  JSON logs
                       retry x2, max event age 1 h           │                          ▼
                       └─ all attempts failed ──> SQS on-failure queue          Log group /aws/lambda/<name> (14 days)
                                                              │
  CloudWatch alarms:  Errors (Sum >= 1) ─┐
                      Throttles (Sum >= 1) ─┼──> SNS topic (SSL only) ──> e-mail (optional)
                      Failure queue messages (Max >= 1) ─┘
```

### Main components

| Component | Role |
| --- | --- |
| `Function` | Python 3.13 on ARM64 (Graviton), inline code, 256 MB, 10 s timeout, `GREETING` environment variable |
| `LogGroup` | `/aws/lambda/<project>-<env>-hello`, 14-day retention, deleted with the stack |
| `ExecutionRole` | No managed policy. May write to its own log group and send to the failure queue only |
| `Version` + `Alias` (`live`) | `currentVersion` publishes a version when code or configuration changes; `live` points to it |
| `EventInvokeConfig` (on `live`) | Async retries (2), maximum event age (1 hour), on-failure destination |
| `FailureQueue` (SQS) | Receives async events that failed every attempt, kept 14 days |
| `FunctionUrl` (on `live`) | HTTPS endpoint with `AWS_IAM` auth |
| Alarms + `AlarmTopic` | Errors, Throttles and failure-queue alarms, notifying on ALARM and OK |

## 🎯 Design Decisions

### 1. The function's own log group, created by the stack

If you do nothing, Lambda creates `/aws/lambda/<function-name>` the first time the function writes a log, with **no expiry**. That log group is not in the stack: logs pile up (and cost money) forever, and `cdk destroy` leaves it behind. Here a `logs.LogGroup` is created with `retention` and `RemovalPolicy.DESTROY` and passed to the function as `logGroup`, so the template sets `LoggingConfig.LogGroup`. `logRetentionDays` is checked at synth time against the values CloudWatch Logs accepts (for example, 10 fails, 14 passes).

The old `logRetention` property of `Function` did the same with a custom resource Lambda function; a `LogGroup` construct needs no extra function.

Logs are written as **JSON** (`loggingFormat: JSON`) with an application log level (`INFO`) and a system log level (`WARN`). Python's `logging` then writes one JSON object per line, which CloudWatch Logs Insights can query by field, and the level can be changed without changing the code.

### 2. Its own execution role, scoped to its own resources

Without `role`, CDK creates a role with the managed policy `AWSLambdaBasicExecutionRole`, which may create and write to **any** log group in the account. Here the role has no managed policy: `logGroup.grants.write(role)` allows `logs:CreateLogStream` and `logs:PutLogEvents` on this log group only, and the destination adds `sqs:SendMessage` on the failure queue. Add other permissions the same way, with `grant*` methods on the resources the function uses.

### 3. Callers use the `live` alias, not `$LATEST`

`$LATEST` changes the moment you deploy. A **version** is an immutable snapshot of code and configuration; an **alias** is a named pointer to a version.

- `fn.currentVersion` publishes a new version only when the code or configuration changes (its logical ID contains a hash of them).
- The `live` alias points to that version. The Function URL, the async configuration and your callers all use `live`.
- To roll back, point `live` to the previous version. Later you can add weighted aliases or CodeDeploy canary deployments on the same alias.

### 4. Function URL with `AWS_IAM`, not `NONE`

A Function URL is the simplest HTTPS endpoint for a function (no API Gateway). With `authType: NONE` anyone on the internet who learns the URL can call it, and every call is billed to you. With `AWS_IAM`, requests must be signed with SigV4 by a principal allowed `lambda:InvokeFunctionUrl`; unsigned requests get `403 Forbidden`. In the template there is **no** `AWS::Lambda::Permission` (CDK adds a public one only for `NONE`). To let another role call it, use `alias.grantInvokeUrl(role)`.

For browsers or public APIs, put API Gateway or CloudFront in front instead of opening the URL.

### 5. Synchronous vs asynchronous invocation

| | Synchronous (`RequestResponse`) | Asynchronous (`Event`) |
| --- | --- | --- |
| Who uses it | Function URL, API Gateway, `aws lambda invoke` | S3 events, SNS, EventBridge, `--invocation-type Event` |
| Caller gets | The result or the error | `202 Accepted` only |
| Retries | The caller decides | Lambda retries (default 2, waiting about 1 and 2 minutes) |
| Failed events | Returned to the caller | **Discarded** unless you set a destination or DLQ |

So async needs its own settings, placed on the alias as `AWS::Lambda::EventInvokeConfig` with `Qualifier: live`:

- `retryAttempts: 2` and `maxEventAge: 1 hour` (the default is 6 hours; an event older than that is not worth processing for this sample).
- `onFailure: SqsDestination`. The message contains the original event plus the error, so you can inspect and replay it. A destination gives more context than a DLQ, which only gets the event.

An `EventInvokeConfig` applies to **one qualifier**. Settings on the function (`$LATEST`) do nothing for calls to `live`, so configure them on the alias you call.

### 6. Memory, timeout and concurrency are explicit

- **Memory 256 MB**: CPU is allocated in proportion to memory; 128 MB is cheapest but slow for anything CPU bound. Measure with the `REPORT` log line (`Max Memory Used`, `Duration`).
- **Timeout 10 s**: the default is 3 s, the maximum 900 s. Set it a little above the real worst case: a stuck call with a 900 s timeout bills 15 minutes.
- **Reserved concurrency (optional)**: caps the function and guarantees it capacity. New accounts may have an account concurrency of only 10, and Lambda requires 10 to stay unreserved, so reserving any fails the deployment there. It is commented out in `dev-params.ts`.
- **ARM64**: Graviton is about 20% cheaper per GB-second than x86 and runs this Python code unchanged.

### 7. Three alarms every function needs

| Alarm | Metric | Why |
| --- | --- | --- |
| `<name>-errors` | `AWS/Lambda Errors` Sum ≥ 1 in 5 min | Unhandled exceptions and timeouts |
| `<name>-throttles` | `AWS/Lambda Throttles` Sum ≥ 1 in 5 min | Concurrency limit reached; callers were rejected |
| `<name>-async-failures` | `AWS/SQS ApproximateNumberOfMessagesVisible` Max ≥ 1 | An async event was given up; someone must look at it |

The Lambda metrics use the `FunctionName` dimension, which counts every version and alias. Missing data is `notBreaching`: no invocation means no error. The SNS topic has `enforceSSL`; that creates a topic policy that replaces the default one, so a statement explicitly allows `cloudwatch.amazonaws.com` to publish.

## ⚙️ Parameters

`parameters/dev-params.ts` (`lambdaBasics`):

| Parameter | Default | Description |
| --- | --- | --- |
| `memorySize` | 256 | MB |
| `timeoutSeconds` | 10 | Seconds |
| `reservedConcurrentExecutions` | unset | See decision 6 |
| `logRetentionDays` | 14 | A value CloudWatch Logs accepts |
| `applicationLogLevel` | `INFO` | `TRACE` … `FATAL` |
| `greeting` | `Hello from Lambda` | `GREETING` environment variable |
| `asyncInvoke.maxEventAgeSeconds` | 3600 | 60–21600 |
| `asyncInvoke.retryAttempts` | 2 | 0–2 |
| `alarms.errorsThreshold` / `throttlesThreshold` | 1 / 1 | Per period |
| `alarms.periodMinutes` | 5 | |
| `alarms.notificationEmail` | unset | E-mail subscribed to the topic |

## 💰 Cost

Rough monthly estimate for ap-northeast-1 (an estimate, check the AWS pricing pages):

| Item | Calculation | USD/month |
| --- | --- | --- |
| Lambda | 100,000 requests × 100 ms × 256 MB on ARM64 | about 0.05 (within the free tier) |
| CloudWatch alarms | 3 standard alarms × $0.10 | 0.30 |
| CloudWatch Logs | ingestion about $0.76/GB; a few MB for the sample | < 0.01 |
| SQS, SNS | a few requests | < 0.01 |
| **Total** | | **about 0.40** |

There is no hourly charge: with no traffic, only the alarms cost money.

## 📋 Prerequisites

- Node.js and npm, the AWS CLI v2, and a profile named `<project>-<env>`
- The account bootstrapped for CDK in the target Region

## 🚀 Deploy

```bash
cd infrastructure
npm ci
cd workspaces/lambda-basics
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

## 🔍 Try it manually

The function name is `<project>-dev-hello`; the stack outputs show the URL and the queue URL.

```bash
export AWS_PROFILE=<project>-dev
FN=<project>-dev-hello

# 1. Synchronous invocation of the live alias
aws lambda invoke --function-name $FN --qualifier live \
  --cli-binary-format raw-in-base64-out --payload '{}' out.json && cat out.json

# 2. Function URL: unsigned is rejected, SigV4-signed works
URL=$(aws cloudformation describe-stacks --stack-name <project>-dev-lambda-basics \
  --query "Stacks[0].Outputs[?OutputKey=='FunctionUrl'].OutputValue" --output text)
curl -i "$URL"                      # 403 Forbidden
eval "$(aws configure export-credentials --format env)"
curl -i "$URL" --aws-sigv4 "aws:amz:ap-northeast-1:lambda" \
  --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
  -H "x-amz-security-token: $AWS_SESSION_TOKEN"   # 200 (omit the header for long-term keys)

# 3. Async failure: 1 attempt + 2 retries, then the event lands in the failure queue (about 3+ minutes)
aws lambda invoke --function-name $FN --qualifier live --invocation-type Event \
  --cli-binary-format raw-in-base64-out --payload '{"fail": true}' /dev/null
QUEUE=$(aws cloudformation describe-stacks --stack-name <project>-dev-lambda-basics \
  --query "Stacks[0].Outputs[?OutputKey=='FailureQueueUrl'].OutputValue" --output text)
aws sqs receive-message --queue-url "$QUEUE"

# 4. Logs (JSON)
aws logs tail /aws/lambda/$FN --since 15m
```

After step 3, the `errors` alarm and then the `async-failures` alarm should go to ALARM.

## 📊 Observed results

| Test | Result |
| --- | --- |
| Invoke the `live` alias | `200`, version `1` |
| Function URL, unsigned / SigV4-signed | `403` / `200` |
| Async failure (`{"fail": true}`) | Attempts at 0 s, 61 s and 172 s, then the event reached the failure queue right after the third one |
| Failure record | `condition: RetriesExhausted`, `approximateInvokeCount: 3`, plus the original payload and the error |
| `errors` alarm | ALARM 51 s after the first failure; published to the topic |
| `async-failures` alarm | ALARM 2 min 19 s after the event reached the queue; published to the topic |
| Logs | Every application line is JSON with `level` and `requestId` |

- **Not tested**: throttling and its alarm, and e-mail delivery.

## 🧪 Tests

```bash
npm test -w workspaces/lambda-basics
```

| Test | What it checks |
| --- | --- |
| `test/unit/lambda-basics.test.ts` | Runtime, architecture, memory, timeout, concurrency, log group and logging config, role permissions, alias and version, async config on the alias, Function URL auth, alarms, topic policy |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions, with a reason for every suppression |
| `test/snapshot/snapshot.test.ts` | Template and resource counts |

### cdk-nag suppressions

| Rule | Resource | Reason |
| --- | --- | --- |
| AwsSolutions-L1 | Function | Runtime pinned to python3.13 on purpose; L1 compares with the newest runtime aws-cdk-lib knows (python3.15 in 2.276) |
| AwsSolutions-SQS3 | FailureQueue | It is itself the failure destination |
| AwsSolutions-SNS2 | AlarmTopic | Alarm state changes only; CloudWatch cannot use the AWS managed SNS key, a CMK variant is in `ecs-alb-composite-alarms` |
| AwsSolutions-IAM5 | Execution role policy | The log group ARN ends with `:*` so it covers the log streams Lambda creates |

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

The log group and the queue are deleted with the stack.

## 📚 References

- [Lambda function URLs: access control](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html)
- [Lambda versions](https://docs.aws.amazon.com/lambda/latest/dg/configuration-versions.html) and [aliases](https://docs.aws.amazon.com/lambda/latest/dg/configuration-aliases.html)
- [Asynchronous invocation](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async.html)
- [Sending Lambda function logs to CloudWatch Logs](https://docs.aws.amazon.com/lambda/latest/dg/monitoring-cloudwatchlogs.html)
- [Lambda function scaling and concurrency](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html)
- [AWS CDK `aws-lambda` module](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_lambda-readme.html)
