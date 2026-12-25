# S3 Event to Batch — A File Arrival Starts a Batch on a Resident Server

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-25. See [Observed results](#-observed-results).

Many systems moved to AWS still run their batches on a resident batch server, started by a file that another system drops (via SFTP, a file-transfer product, or a direct upload). This pattern replaces the cron job that polls a directory: the file landing in S3 starts the batch, Step Functions waits for it, and alarms report every way a run can be lost.

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
Sender ── PutObject inbound/<file> ──> S3 bucket (EventBridge notifications on)
                                            │ Object Created (key prefix = inbound/)
                                            ▼
                                   EventBridge rule ── retries, max event age ──> SQS DLQ ──> alarm "not started"
                                            │ input: { bucket, key, size, eventId }
                                            ▼
                     Step Functions:  SendCommand ─> Wait ─> GetCommandInvocation ─> Success / Pending… (loop) / Failed
                                            │ ssm:SendCommand (document parameters validated by allowedPattern)
                                            ▼
                     EC2 batch server (isolated subnet, no inbound, VPC endpoints for SSM/Logs, S3 gateway endpoint)
                       reads inbound/<file>, writes processed/<file>.result.json, output to CloudWatch Logs

Alarms -> SNS (KMS):  executions failed, executions timed out, events left in the DLQ, [no file for N hours]
```

## 🎯 Design Decisions

### 1. EventBridge notifications instead of an S3 notification configuration

With `eventBridgeEnabled`, every Object Created event goes to EventBridge, and consumers add rules without touching the bucket. The rule filters on the key prefix, so the batch output (`processed/`) never starts another batch; the stack rejects overlapping prefixes.

### 2. Step Functions waits for Run Command explicitly

Run Command has no `.sync` integration. The workflow sends the command, waits, and polls `GetCommandInvocation` until the status leaves Pending/InProgress/Delayed. `InvocationDoesNotExist` right after the send is retried. Any other final status (Failed, Cancelled, TimedOut…) fails the execution with the status in the cause.

### 3. Every way a file can be lost has an alarm

| What goes wrong | Signal |
| --- | --- |
| The batch fails or is cancelled | `ExecutionsFailed` |
| The batch hangs past the execution timeout | `ExecutionsTimedOut` (the execution timeout is longer than the delivery and command timeouts together) |
| EventBridge cannot start the workflow | Event in the DLQ after retries and the maximum event age |
| The sender stops sending (optional) | No `ExecutionsStarted` for N hours, missing data counted as breaching |

### 4. The object key never reaches the shell unchecked

The key comes from whoever uploads the file and is substituted into the document's shell command. The document parameters have an `allowedPattern` without quotes, spaces, `$`, backticks or `;`, so `SendCommand` rejects anything that could break out of the quotes, and that run fails visibly. Keys with other characters (for example spaces) are not processed: widen the pattern only together with a safer way of passing the value.

### 5. The batch server has no way in and no way out to the internet

The instance runs in an isolated subnet with no inbound rule. Run Command reaches it through the SSM VPC endpoints, and S3 through a gateway endpoint. Its role can read only `inbound/*` and write only `processed/*`.

### 6. Two timeouts, because `TimeoutSeconds` does not limit the run time

`TimeoutSeconds` of `SendCommand` only limits how long Run Command waits for the agent to start the command. The run time is limited by `timeoutSeconds` in the document step (3600 seconds when it is left out). The parameters are separate: `deliveryTimeoutSeconds` and `commandTimeoutSeconds`.

### 7. The topic policy must allow CloudWatch explicitly

`enforceSSL: true` creates a topic policy that replaces the SNS default policy. The stack therefore allows `sns:Publish` for `cloudwatch.amazonaws.com`; without it every alarm notification fails while the stack looks healthy.

## 📊 Observed results

| Test | Result |
| --- | --- |
| Normal file | Execution started about 1 second after the upload and succeeded in 30 seconds. The batch itself took a few seconds; the rest is the 30-second poll interval |
| Key longer than 100 characters | Succeeded (the comment of the command carries the event ID, not the key) |
| Key with a space | Failed at once with `Ssm.InvalidParametersException`; `batch-failed` notified |
| Object outside `inbound/` | No execution |
| Batch server stopped | Failed at once with `Ssm.InvalidInstanceIdException`; Run Command does not queue for a stopped instance. After a restart (17 seconds until the agent was online) `redrive-execution` finished the same file |
| EventBridge not allowed to start the workflow | The event was in the DLQ within 20 seconds with `ERROR_CODE=NO_PERMISSIONS`; `batch-not-started` notified |
| `TimeoutSeconds: 30` with a 42-second command | **Succeeded.** With an execution timeout of 30 seconds it was killed (`ExecutionTimedOut`, exit code 137) |

- `batch-failed` notifies when the alarm changes state. Further failures while it is in ALARM send nothing, so check the execution list as well as the notification.
- **Not tested**: the execution timeout of the state machine and the optional no-arrival alarm.

## 💰 Cost

ap-northeast-1, on-demand, 730 hours a month, with the default parameters:

| Item | Calculation | USD/month |
| --- | --- | --- |
| Interface VPC endpoints (4, one AZ) | 4 × $0.014 × 730 | 40.88 |
| EC2 `t4g.micro` | $0.0108 × 730 | 7.88 |
| EBS gp3 8 GB | 8 × $0.096 | 0.77 |
| Alarms | 3 × $0.10 | 0.30 |
| KMS key | 1 × $1.00 | 1.00 |
| **Total** | | **about 50.8** |

Step Functions costs $0.025 per 1,000 transitions, and a short batch takes about 6. Logs, S3 and endpoint data processing are not included. The endpoints are 80% of the cost: share them when the VPC already has some. Running the sample costs about $0.07 per hour.

## 📋 Prerequisites

- Node.js and npm, the AWS CLI, `jq` (for `test-batch.sh`), and a profile named `<project>-<env>`
- The account bootstrapped for CDK in the target Region

## 🚀 Deploy and try

```bash
cd infrastructure
npm ci
cd workspaces/s3-event-stepfunctions-batch
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all

# Upload a file, wait for the execution and check the result file
./test-batch.sh --project ${PROJECT} --env ${ENV}
```

The SSM Agent needs a few minutes after the first boot before the instance accepts commands.

## 🧪 Tests

```bash
npm test -w workspaces/s3-event-stepfunctions-batch
```

| Test | What it checks |
| --- | --- |
| `test/unit/s3-event-stepfunctions-batch.test.ts` | Event pattern, retries and DLQ, the polling workflow, the key pattern (including unsafe keys), least-privilege S3 access, alarms, parameter validation |
| `test/unit/process-object.test.ts` | Runs the batch script in bash with a stubbed AWS CLI and checks its exit status |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions |
| `test/snapshot/snapshot.test.ts` | Template and resource counts |

## ⚙️ Customization

- **The real batch**: replace `src/ssm/process-object.sh`. It is embedded in the SSM document at synth time.
- **Containers instead of a resident server**: replace the Run Command steps with an ECS `RunTask` step using the `.sync` integration, which waits for the task without polling.
- **Files from another account**: forward the Object Created events with an EventBridge rule to the other account's event bus.

## 🔧 Troubleshooting

Run `./test-batch.sh` first: it shows whether the event, the execution or the batch fails.

| Symptom | What to check |
| --- | --- |
| `Ssm.InvalidInstanceIdException` | The instance is stopped or the agent is offline. Start it, then `aws stepfunctions redrive-execution --execution-arn <arn>` |
| `Ssm.InvalidParametersException` | The key contains a character outside `allowedPattern` |
| `BatchFailed` although the result file exists | The script ended with a non-zero status after its work. Read the stderr stream in `/<project>-<env>/batch/run-command` |
| `invalid repeat count` when deploying | Systems Manager compiles `allowedPattern` with RE2, which rejects repeat counts above 1000 |

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```
