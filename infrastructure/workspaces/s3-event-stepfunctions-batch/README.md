# S3 Event to Batch — A File Arrival Starts a Batch on a Resident Server

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **Status: draft.** Unit, snapshot and cdk-nag tests pass and `cdk synth` succeeds. It has not been deployed yet, and the architecture diagram is still to be drawn.

Many systems moved to AWS still run their batches on a resident batch server, started by a file that another system drops (via SFTP, a file-transfer product, or a direct upload). This pattern replaces the cron job that polls a directory: the file landing in S3 starts the batch, Step Functions waits for it, and alarms report every way a run can be lost.

## 🏗️ Architecture Overview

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
| The batch hangs past the execution timeout | `ExecutionsTimedOut` (the execution timeout is longer than the command timeout) |
| EventBridge cannot start the workflow | Event in the DLQ after retries and the maximum event age |
| The sender stops sending (optional) | No `ExecutionsStarted` for N hours, missing data counted as breaching |

### 4. The object key never reaches the shell unchecked

The key comes from whoever uploads the file and is substituted into the document's shell command. The document parameters have an `allowedPattern` without quotes, spaces, `$`, backticks or `;`, so `SendCommand` rejects anything that could break out of the quotes, and that run fails visibly. Keys with other characters (for example spaces) are not processed: widen the pattern only together with a safer way of passing the value.

### 5. The batch server has no way in and no way out to the internet

The instance runs in an isolated subnet with no inbound rule. Run Command reaches it through the SSM VPC endpoints, and S3 through a gateway endpoint. Its role can read only `inbound/*` and write only `processed/*`.

## 💰 Cost

Cost drivers (check the current prices on the AWS pricing pages; this draft has no measured estimate yet):

- EC2 instance and EBS volume (the sample uses a small Graviton instance)
- Interface VPC endpoints (SSM, SSM Messages, EC2 Messages, CloudWatch Logs), charged per hour and per GB
- Step Functions state transitions (each poll is a few transitions), EventBridge, SQS, SNS, KMS, CloudWatch Logs and alarms, S3

## 🚀 Deploy and try

```bash
cd infrastructure
npm ci
cd workspaces/s3-event-stepfunctions-batch
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all

# Upload a file and watch the execution start
aws s3 cp ./sample.csv s3://<DataBucketName>/inbound/sample.csv --profile ${PROJECT}-${ENV}
aws stepfunctions list-executions --state-machine-arn <StateMachineArn> --profile ${PROJECT}-${ENV}
```

The SSM Agent needs a few minutes after the first boot before the instance accepts commands.

## 🧪 Tests

```bash
npm test -w workspaces/s3-event-stepfunctions-batch
```

| Test | What it checks |
| --- | --- |
| `test/unit/s3-event-stepfunctions-batch.test.ts` | Event pattern, retries and DLQ, the polling workflow, the key pattern (including unsafe keys), least-privilege S3 access, alarms, parameter validation |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions |
| `test/snapshot/snapshot.test.ts` | Template and resource counts |

## ⚙️ Customization

- **The real batch**: replace `src/ssm/process-object.sh`. It is embedded in the SSM document at synth time.
- **Containers instead of a resident server**: replace the Run Command steps with an ECS `RunTask` step using the `.sync` integration, which waits for the task without polling.
- **Files from another account**: forward the Object Created events with an EventBridge rule to the other account's event bus.

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```
