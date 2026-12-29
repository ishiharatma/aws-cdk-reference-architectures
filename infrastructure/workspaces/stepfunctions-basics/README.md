# Step Functions Basics - AWS CDK Reference Architecture

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> [!NOTE]
> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

An AWS Step Functions **Standard** workflow for a small order flow, written with CDK and the **JSONata** query language. It walks through the state types you use every day (Pass, Task, Choice, Parallel, Map, Wait, Succeed, Fail), shows two ways to call DynamoDB **without Lambda**, and puts Retry (exponential backoff + jitter) and Catch (failure notification to SNS) in the places where they belong. Execution history goes to CloudWatch Logs, executions are traced with X-Ray, and an alarm fires on failed executions.

## 📑 Table of Contents

- [Architecture Overview](#️-architecture-overview)
- [Design Decisions](#-design-decisions)
- [Parameters](#️-parameters)
- [Deployment and Manual Test](#-deployment-and-manual-test)
- [Observed results](#-observed-results)
- [Testing Strategy](#-testing-strategy)
- [Cost Estimate](#-cost-estimate)
- [Cleanup](#-cleanup)
- [References](#-references)

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
StartExecution (CLI / console / EventBridge / API Gateway ...)
  │
  ▼
┌────────────────────── State machine: <project>-<env>-order-flow (STANDARD, JSONata) ──────────────────────┐
│ ReceiveOrder (Pass)            assign $orderId                                                              │
│   ▼                                                                                                         │
│ ValidateOrder (Task: lambda:invoke) ──► Lambda: <project>-<env>-validate-order (Python)                     │
│   │  Retry: Lambda service errors / TransientValidationError (backoff + cap + FULL jitter)                  │
│   │  Catch: States.ALL ─────────────────────────────────────────────┐                                       │
│   ▼                                                                 │                                       │
│ IsOrderValid (Choice) ── otherwise ──► OrderRejected (Fail)         │                                       │
│   │ valid = true                                                    │                                       │
│   ▼                                                                 │                                       │
│ PersistOrder (Parallel)  Catch: States.ALL ─────────────────────────┤                                       │
│   ├─ SaveOrderHeader (Task: dynamodb:putItem, optimized) ──► DynamoDB <project>-<env>-order-flow-orders  ORDER#id/META │
│   └─ SaveOrderLines (Map over items, MaxConcurrency 5)                                                      │
│        └─ PutOrderLine (Task: aws-sdk:dynamodb:putItem) ──► DynamoDB  ORDER#id/LINE#sku                     │
│   ▼                                                                 ▼                                       │
│ WaitForConfirmation (Wait 10 s)                         NotifyFailure (Task: sns:publish) ──► SNS topic    │
│   ▼                                                                 ▼                     (KMS CMK)  ──► e-mail │
│ OrderAccepted (Succeed)                                 OrderFailed (Fail)                                  │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
  │ logs (level ALL / ERROR …)           │ traces                  │ metrics
  ▼                                      ▼                         ▼
CloudWatch Logs                        AWS X-Ray        Alarm: ExecutionsFailed + TimedOut + Aborted >= 1 ──► SNS topic
/aws/vendedlogs/states/<project>-<env>-order-flow
```

### Main Components

| Component | What it does |
|---|---|
| State machine (Standard, JSONata) | The order flow. Timeout 5 minutes, X-Ray tracing on, logging to CloudWatch Logs |
| Lambda `validate-order` (Python, inline) | Checks the order and computes the total. Returns `valid: false` for business errors, raises `TransientValidationError` only for retryable technical errors |
| DynamoDB `order-flow-orders` (on-demand, PITR) | Single table: the order header (`ORDER#<id>` / `META`) and its lines (`ORDER#<id>` / `LINE#<sku>`) |
| SNS topic (KMS customer managed key) | Failure notifications from the workflow and from the alarm; optional e-mail subscription |
| CloudWatch alarm | `ExecutionsFailed + ExecutionsTimedOut + ExecutionsAborted >= 1` in 5 minutes, notifies the topic (ALARM and OK) |

## 🎯 Design Decisions

### Standard vs Express

| | Standard (this pattern) | Express |
|---|---|---|
| Max duration | 1 year | 5 minutes |
| Execution semantics | Exactly-once per state | At-least-once (async) / at-most-once (sync) |
| Billing | Per state transition | Per request + duration and memory |
| Execution history | Kept by the service for 90 days, visible in the console | Only in CloudWatch Logs (if you enable logging) |
| `.sync` and `waitForTaskToken` | Supported | Not supported |

The order flow is a business process: we want exactly-once steps, a visual execution history to debug one order, and the option to wait for a human or a long job later. That is Standard. Choose Express for high-volume, short, idempotent event processing (for example, transforming every record of a stream), where the per-transition price of Standard would dominate.

### Service integration patterns

Step Functions can call a service in three ways. This pattern uses the first one everywhere, because every call here finishes in milliseconds.

| Pattern | Resource suffix | The state waits for | Typical use |
|---|---|---|---|
| Request-response | (none), e.g. `arn:aws:states:::lambda:invoke` | The API response only | Lambda, DynamoDB, SNS, SQS calls |
| Run a job | `.sync` | The job to finish (Step Functions polls for you) | ECS RunTask, Glue job, CodeBuild, nested state machine |
| Wait for callback | `.waitForTaskToken` | Someone to call `SendTaskSuccess` / `SendTaskFailure` with the token | Human approval, external systems |

Two flavours of request-response integration are shown side by side:

- **Optimized integration** (`tasks.DynamoPutItem`, resource `arn:aws:states:::dynamodb:putItem`): CDK knows the API, generates the least-privilege policy (`dynamodb:PutItem` on the table) and gives you typed attribute values.
- **AWS SDK integration** (`tasks.CallAwsService`, resource `arn:aws:states:::aws-sdk:dynamodb:putItem`): reaches almost every AWS API. You write the raw API parameters, and you list `iamResources` yourself.

Neither needs a Lambda function: no code to maintain, no cold start, no Lambda cost. Keep Lambda for real business logic (here: validation).

### JSONata instead of JSONPath

The state machine sets `queryLanguage: JSONATA`, and every state is created with the `*.jsonata()` factory (`sfn.Pass.jsonata`, `tasks.LambdaInvoke.jsonata` …). With JSONata:

- `Arguments` and `Output` replace the five JSONPath fields (`InputPath`, `Parameters`, `ResultSelector`, `ResultPath`, `OutputPath`). For example `ValidateOrder` outputs `{ order: $states.input, validation: $states.result.Payload }` in one place.
- Expressions such as `"ORDER#" & $orderId` and `$string(total)` (DynamoDB numbers are strings) need no intrinsic functions.
- **Workflow variables** (`Assign`): `ReceiveOrder` stores `$orderId` once, and the Parallel branches, the Map iterations and the failure notification read it. The data passed between states stays small.

### Retry and Catch

- **Business error ≠ technical error.** An invalid order is a normal result (`valid: false`) routed by the Choice state to `OrderRejected`. It is not retried and does not page anyone. Only technical errors are raised as exceptions.
- **Retry only what can succeed on a second try, and only idempotent operations.** `ValidateOrder` retries the Lambda service errors (`Lambda.ServiceException`, `Lambda.TooManyRequestsException` …) and the custom `TransientValidationError`. We set `retryOnServiceExceptions: false` and declare the errors CDK would retry by default, plus `Lambda.TooManyRequestsException`, explicitly, so the policy is visible in one place and uses our backoff values. The two DynamoDB writes are `PutItem` with a fixed key (writing the same order twice gives the same item), so retrying `States.TaskFailed` is safe. For a non-idempotent call, list the exact error names instead.
- **Backoff + cap + jitter.** `IntervalSeconds` × `BackoffRate`ⁿ, capped by `MaxDelaySeconds`, with `JitterStrategy: FULL` so that many executions failing at the same moment (for example during throttling) do not retry in lock-step.
- **Catch at the boundary.** Errors left after the retries are caught on `ValidateOrder` and on the `PersistOrder` Parallel state (a failed branch fails the whole Parallel state), sent to `NotifyFailure` (SNS publish with the order id, the execution ARN, `Error` and `Cause`), and the execution ends in `OrderFailed`. The execution status stays **Failed**, so the alarm and the execution list still show it. Catching and then succeeding would hide the failure.

### Logging levels and X-Ray

| Level | What is logged |
|---|---|
| `ALL` | Every history event (state entered / exited, task scheduled / succeeded …) |
| `ERROR` | Only error events (failed tasks, failed executions) |
| `FATAL` | Only events of failed executions |
| `OFF` | Nothing |

The dev parameters use `ALL` with `includeExecutionData: true` because this is a learning pattern: you can follow every state input and output in CloudWatch Logs. In production, `ERROR` with `includeExecutionData: false` is a common choice: CloudWatch Logs ingestion is billed per GB and the state data can contain personal data. Note that cdk-nag rule `AwsSolutions-SF1` expects `ALL`, so a production stack using `ERROR` needs a suppression with that reason. The log group name starts with `/aws/vendedlogs/states/`, which AWS recommends for Step Functions to avoid the CloudWatch Logs resource policy size limit.

X-Ray tracing is enabled on the state machine and on the Lambda function, so one trace shows the state machine, the Lambda invocation and the DynamoDB / SNS calls.

### Encrypted topic and the alarm

CloudWatch alarms cannot publish to a topic encrypted with the AWS managed key `alias/aws/sns`. The topic therefore uses a customer managed key whose policy allows `cloudwatch.amazonaws.com` (limited by `aws:SourceAccount`). `enforceSSL: true` creates a topic policy, which replaces the default policy, so the topic policy also allows `cloudwatch.amazonaws.com` to publish. `tasks.SnsPublish` grants only `sns:Publish`, so the stack grants `kms:Decrypt` / `kms:GenerateDataKey*` on the key to the state machine role.

### Alarm on the sum of failure metrics

`ExecutionsFailed` alone misses executions that hit the 5-minute timeout (`ExecutionsTimedOut`) or are stopped (`ExecutionsAborted`). A metric math expression adds the three, with `treatMissingData: notBreaching` because no executions means no data points.

## ⚙️ Parameters

`parameters/dev-params.ts` → `orderFlow`:

| Parameter | Dev value | Description |
|---|---|---|
| `logging.level` | `ALL` | `ALL` / `ERROR` / `FATAL` / `OFF` |
| `logging.includeExecutionData` | `true` | Log state input and output |
| `logging.retentionDays` | `14` | Retention of both log groups (must be a valid CloudWatch Logs retention value) |
| `tracingEnabled` | `true` | X-Ray on the state machine and the Lambda function |
| `executionTimeoutMinutes` | `5` | Execution timeout |
| `confirmationWaitSeconds` | `10` | Duration of the Wait state |
| `mapMaxConcurrency` | `5` | Parallel iterations of the Map state |
| `lambdaRetry` | 3 retries, 2 s, ×2, max 10 s | Retry of `ValidateOrder` |
| `dynamoRetry` | 5 retries, 1 s, ×2, max 8 s | Retry of both DynamoDB writes |
| `notificationEmail` | (unset) | E-mail subscribed to the topic |

## 🚀 Deployment and Manual Test

```bash
cd infrastructure
npm ci

# synth (no AWS access needed beyond what CDK lookups require; this pattern has none)
cd workspaces/stepfunctions-basics
CDK_CONTEXT_JSON='{"project":"example","env":"dev"}' CDK_DEFAULT_ACCOUNT=123456789012 \
  CDK_DEFAULT_REGION=ap-northeast-1 npx tsx bin/stepfunctions-basics.ts

# deploy (uses the AWS CLI profile ${PROJECT}-${ENV})
export PROJECT=example ENV=dev
npm run bootstrap          # first time only, per account/region
npm run stage:deploy:all
```

Start executions (replace the ARN with the `StateMachineArn` output):

```bash
SM_ARN=arn:aws:states:ap-northeast-1:<account-id>:stateMachine:example-dev-order-flow

# 1. Happy path: Choice → Parallel (header + 2 lines) → Wait → Succeed
aws stepfunctions start-execution --state-machine-arn "$SM_ARN" --input '{
  "orderId": "o-1001", "customerId": "c-1",
  "items": [{"sku": "A-1", "quantity": 2, "unitPrice": 500}, {"sku": "B-2", "quantity": 1, "unitPrice": 1200}]
}'

# 2. Business rejection: ends in OrderRejected, no notification
aws stepfunctions start-execution --state-machine-arn "$SM_ARN" --input '{"orderId": "o-1002", "customerId": "c-1", "items": []}'

# 3. Technical failure: 3 retries with jitter, then NotifyFailure → OrderFailed, then the alarm
aws stepfunctions start-execution --state-machine-arn "$SM_ARN" --input '{
  "orderId": "o-1003", "customerId": "c-1", "simulateTransientError": true,
  "items": [{"sku": "A-1", "quantity": 1, "unitPrice": 500}]
}'

# Check the result and the items written
aws stepfunctions describe-execution --execution-arn <executionArn> --query '{status:status,output:output}'
aws dynamodb query --table-name example-dev-order-flow-orders \
  --key-condition-expression 'pk = :pk' --expression-attribute-values '{":pk":{"S":"ORDER#o-1001"}}'
```

In the console, open the execution's **Graph view** and **Events** to see the retries (with their jittered wait times) and the variables, and the X-Ray trace map for the end-to-end trace.

## 📊 Observed results

| Test | Result |
| --- | --- |
| Valid order | `SUCCEEDED` in 10.6 s (10 s of it is the Wait state); output `{"orderId":"o-1001","status":"ACCEPTED","total":2200}` |
| Items written | One `META` item and two `LINE#` items |
| Order without items | `FAILED` with `OrderRejected` in 0.2 s; nothing written, no `NotifyFailure` |
| `simulateTransientError` | 4 attempts, then `NotifyFailure` and `OrderFlowFailed` after 5.2 s |
| Alarm | `executions-failed` went to ALARM 16 s after the last failure and published to the topic |
| Logs and traces | Execution events in the vended log group, one X-Ray trace per execution |

- **Full jitter can mean almost no wait.** The three waits before the retries were 2.1 s, 0.02 s and 2.1 s. Do not rely on a minimum interval between attempts.
- **The alarm also counts business rejections.** `OrderRejected` ends in `FAILED`, so `ExecutionsFailed` includes it even though the workflow sends no notification of its own. End that branch in a Succeed state if a rejection should not page anyone.
- **Not tested**: the state machine timeout, a failure inside the Parallel state, and e-mail delivery.

## 🧪 Testing Strategy

```bash
cd infrastructure/workspaces/stepfunctions-basics
npm test   # unit + snapshot + cdk-nag
```

- `test/unit/order-flow.test.ts` parses the synthesized `DefinitionString` (ASL) and checks the state graph, the Retry and Catch blocks, the integrations used, the IAM policy of the state machine role and the alarm.
- `test/snapshot` detects unintended template changes.
- `test/compliance/cdk-nag.test.ts` runs AwsSolutions checks. Suppressions (each with a reason): the managed `AWSLambdaBasicExecutionRole`, and the wildcard resources CDK generates for log delivery, X-Ray, `<function-arn>:*` and `kms:GenerateDataKey*`.

## 💰 Cost Estimate

Rough monthly estimate for ap-northeast-1 with 10,000 orders per month (an estimate: check the current pricing pages).

| Item | Assumption | Approx. USD / month |
|---|---|---|
| Step Functions Standard | ~12 state transitions per order (2 lines) → ~120,000 transitions; the first 4,000 per month are free | ~3 |
| Lambda | 10,000 invocations, 128 MB, < 100 ms | < 0.1 |
| DynamoDB on-demand | 30,000 writes, a few MB stored, PITR | < 0.1 |
| KMS customer managed key | 1 key + requests | ~1 |
| CloudWatch alarm | 1 alarm with 3 metrics | ~0.3 |
| CloudWatch Logs | Level `ALL` with execution data, a few hundred MB | ~0.5–2 |
| X-Ray | 10,000 traces (within the 100,000 free traces) | 0 |
| **Total** | | **~5–7** |

With no executions, the fixed cost is the KMS key and the alarm (about 1.3 USD).

## 🧹 Cleanup

```bash
export PROJECT=example ENV=dev
npm run stage:destroy:all
```

The table, the log groups and the KMS key use `RemovalPolicy.DESTROY` because this is a sample. The KMS key is scheduled for deletion (7–30 days, CloudFormation default 30) rather than deleted immediately. Change the removal policies before using this pattern for real data.

## 📚 References

- [Choosing workflow type in Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/choosing-workflow-type.html)
- [Discover service integration patterns in Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/connect-to-resource.html)
- [Handling errors in Step Functions workflows](https://docs.aws.amazon.com/step-functions/latest/dg/concepts-error-handling.html)
- [Transforming data with JSONata in Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/transforming-data.html)
- [Passing data between states with variables](https://docs.aws.amazon.com/step-functions/latest/dg/workflow-variables.html)
- [Logging execution history in CloudWatch Logs](https://docs.aws.amazon.com/step-functions/latest/dg/cw-logs.html)
- [AWS CDK: aws-cdk-lib.aws_stepfunctions module](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_stepfunctions-readme.html)
