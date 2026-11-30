# Sandbox Jobs with Approval: Lambda durable functions + Lambda MicroVMs - AWS CDK Reference Architecture

[![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md)
[![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

A job runs two shell commands in an isolated **Lambda MicroVM**: a *plan* command, then, after a person approves its output, an *apply* command **in the same MicroVM, with the plan's files and memory still in place**. One **Lambda durable function** orchestrates the whole job: it launches the MicroVM, waits for the in-VM agent to report, **suspends the MicroVM while it waits for the approver**, resumes it for apply and terminates it.

Each service does what the other cannot:

| | Lambda durable functions | Lambda MicroVMs |
|---|---|---|
| Role here | Orchestration: steps, retries, waits, compensation | Execution: untrusted commands, state between phases |
| While waiting for the approver | Suspended, no compute billed | Suspended, memory and disk kept, compute not billed |
| Limit that shapes the design | Execution up to 1 year | Lifetime up to 8 hours (running + suspended) |

> **Status: deploy-verified on 2026-11-30** (ap-northeast-1, `aws-cdk-lib` 2.276.0, Lambda MicroVMs base image `al2023-1`). See [Deploy verification results](#-deploy-verification-results).

## 📑 Table of Contents

- [Architecture Overview](#️-architecture-overview)
- [Design Decisions and Best Practices](#-design-decisions-and-best-practices)
- [Cost](#-cost)
- [Security Considerations](#-security-considerations)
- [Prerequisites](#-prerequisites)
- [Deployment](#-deployment)
- [Usage](#usage)
- [Testing Strategy](#-testing-strategy)
- [Operations](#-operations)
- [Deploy verification results](#-deploy-verification-results)
- [Cleanup](#-cleanup)
- [References](#-references)

## 🏗️ Architecture Overview

![Architecture Diagram](overview.drawio.svg)

```text
Client (SigV4 / IAM)
  ▼
API Gateway (REST, AWS_IAM, JSON Schema validation, throttling)
  ├─ POST /jobs                 → StartJob ──Invoke(Event, DurableExecutionName = job-<id>)──▶ Workflow:live (durable)
  ├─ GET  /jobs/{id}            → GetJob ──▶ DynamoDB (status projection: status, MicroVM state, outputs)
  └─ POST /jobs/{id}/decision   → SubmitDecision ──SendDurableExecutionCallbackSuccess──▶ (waiting execution resumes)

Workflow (durable function, alias: live)
  register-job
  plan-result      createCallback (ID goes into the /run hook payload)
  start-sandbox    RunMicrovm(clientToken = job ID) ───────────────▶ MicroVM: /run hook → agent runs plan as uid 1000
                                                                        │ heartbeat every 30 s, result on exit
  ◀──────────────── SendDurableExecutionCallbackHeartbeat / Success ────┘
  record-plan      exit code ≠ 0 → FAILED
  suspend-sandbox  SuspendMicrovm ─────────────────────────────────▶ MicroVM SUSPENDED (memory + /workspace kept)
  wait-for-approval waitForCallback (≤ approvalTimeoutMinutes) → rejected: REJECTED / timeout: EXPIRED
  apply-result     createCallback
  dispatch-apply   ResumeMicrovm + POST https://<endpoint>/jobs/apply (X-aws-proxy-auth) ▶ agent runs apply
  ◀──────────────── callbacks ──────────────────────────────────────────┘
  record-apply     COMPLETED / FAILED
  terminate-sandbox (finally) TerminateMicrovm

Ops: EventBridge "Durable Execution Status Change" (FAILED / TIMED_OUT / STOPPED) ─▶ SNS (alerts, KMS)
     DLQ (SQS) ─▶ CloudWatch alarm ─▶ SNS (alerts)
```

### Components

| Resource | Purpose |
|---|---|
| `WorkflowFunction` (`durableConfig`, alias `live`) | The job as one durable execution. Old versions are retained so in-flight executions resume on the version they started on |
| `AWS::Lambda::MicrovmImage` `SandboxImage` | Node.js 22 image with the agent (`src/microvm-image/agent/index.mjs`). Hooks: ready, validate, run, suspend, resume, terminate on port 8080 |
| MicroVM execution role | Only `lambda:SendDurableExecutionCallback{Success,Failure,Heartbeat}` on this workflow's executions, and writing to the sandbox log group |
| `StartJob` / `GetJob` / `SubmitDecision` | API handlers. The callback ID never leaves the backend |
| DynamoDB `jobs` | Status projection that the API reads, instead of the rate-limited `GetDurableExecution` |
| SQS DLQ, EventBridge rule, CloudWatch alarm, SNS | Alerts for executions that end FAILED / TIMED_OUT / STOPPED |
| CloudWatch Logs `/lambda-microvms/<prefix>-sandbox` | Image build logs and the agent's runtime logs (passed as `logging` to `RunMicrovm`) |

## 🎯 Design Decisions and Best Practices

### 1. The callback exists before the MicroVM does

The plan order travels in the `/run` hook payload, so the callback ID must be known before `RunMicrovm`. `context.createCallback('plan-result')` creates it first; `start-sandbox` then launches the MicroVM with the ID; the workflow awaits the callback promise afterwards. `waitForCallback` (submitter style) is used only for the approval, where the submitter just stores the ID.

The order matters for apply too. In the verification, the agent completed `apply-result` **before** the `dispatch-apply` step that handed it the ID had finished (`CallbackSucceeded` 14:36:45.876, `StepSucceeded dispatch-apply` 14:36:46.028). Creating the callback first makes that race harmless.

### 2. `RunMicrovm` is idempotent per job

Steps run at least once. `start-sandbox` passes the job ID as `clientToken`, so a retried step gets the MicroVM the first attempt launched instead of a second one. The other MicroVM calls read the state first (`GetMicrovm`) and skip work that is already done: suspend on a `SUSPENDED` MicroVM, resume on a `RUNNING` one, terminate on a `TERMINATED` one. The agent ignores a second order with a callback ID it has already accepted.

### 3. Suspend during the approval wait

After the plan, the workflow suspends the MicroVM and then waits for the approver. Neither side uses compute during the wait. On approval, the same MicroVM resumes with its state: in the verification, a file in `/workspace` and a value in `/dev/shm` (memory) written by the plan were both read back by the apply.

`autoResumeEnabled` is `false`, so only the workflow wakes the sandbox. The idle policy is set longer than any command timeout so the platform does not suspend a job mid-command.

### 4. The MicroVM lifetime bounds the approval wait

A durable execution can wait up to a year, but a MicroVM lives at most 8 hours, running and suspended time together (`maximumDurationInSeconds` ≤ 28,800). `microvmLifetime()` derives `maximumDurationInSeconds` from plan + approval + apply timeouts plus margins, and **synthesis fails** when the sum does not fit. If approvals must wait longer, keep the plan output outside the MicroVM (S3) and start a new MicroVM for apply.

### 5. Heartbeats detect a dead sandbox

The plan and apply callbacks have a `timeout` (command limit + 2 minutes) and a `heartbeatTimeout` (3 × 30 s). The agent sends `SendDurableExecutionCallbackHeartbeat` every 30 seconds while a command runs. In the verification, a MicroVM terminated during a 5-minute plan made the job `FAILED` (`PLAN_NO_RESPONSE`) 90 seconds after the last heartbeat, instead of after the 12-minute callback timeout.

The agent kills a command at its own limit and reports `timedOut: true`, so the callback timeout only fires when the agent itself is gone.

### 6. Compensation in `finally`

`terminate-sandbox` runs in a `finally` block once a MicroVM exists: after completion, rejection, expiry, a failed command or an unexpected error. A durable wait suspends the function with a promise that never settles, so `finally` does not run during a wait. `StopDurableExecution` ends the execution without running it; the MicroVM then stays until `maximumDurationInSeconds` (see [Operations](#-operations)), which is why that value is derived from the job timeouts instead of left at 8 hours.

### 7. Job commands do not see the agent's credentials

The agent runs as root only to start commands as uid 1000 (`node`) in `/workspace`, in their own process group, with an environment of `PATH`, `HOME`, `LANG`, `JOB_ID` and `JOB_PHASE` only. In the verification, a command could not read `/proc/1/environ`.

The environment is not enough, though: **the MicroVM metadata endpoint (`169.254.169.254`, IMDSv2-style) gave the execution role's temporary credentials to uid 1000** (verified). The agent therefore adds a policy-routing rule, `ip rule add uidrange 1000-1000 lookup 100` with `unreachable 169.254.0.0/16` in table 100, so the sandbox user cannot reach link-local addresses while root (the agent) still can. This needs `additionalOsCapabilities: ['ALL']` on the image. netfilter was tried first and is not usable in the MicroVM kernel: the iptables owner match failed with `Extension owner revision 0 not supported`, an nftables ruleset with `Operation not supported`. The agent installs the rule before the image snapshot, checks it before every phase, and refuses to run a command (callback failure `IsolationError` → `PLAN_AGENT_ERROR`) when it cannot.

### 8. Rules carried over from the approval workflow

From [lambda-durable-functions-approval](../lambda-durable-functions-approval/): asynchronous invoke with `DurableExecutionName` for idempotent starts, a 409 when an `Idempotency-Key` is reused with a different body (an asynchronous invoke would accept it and send the event to the DLQ), all non-deterministic work inside steps, a DynamoDB status projection, the `live` alias with retained versions, and separation of duties (a requester cannot approve their own job).

## 💰 Cost

Unit prices differ by Region; check the AWS pricing pages. Rates below are US East (N. Virginia) list prices.

| Item | Rate | One job (2-minute plan, 1-hour approval wait, 1-minute apply) |
|---|---|---|
| MicroVM compute (arm64) | $0.0000276944 per vCPU-second + $0.0000036667 per GiB-second | About 3 running minutes at the 1 GiB baseline (0.5 vCPU): about $0.003 |
| MicroVM snapshot while suspended | $0.08 per GB-month | 1 GB for 1 hour: about $0.0001 |
| Durable operations | $8.00 per million | The 8 verification jobs used 86 operations in total (`DurableExecutionOperations`): about $0.0007 |
| Lambda invocations | Usual Lambda pricing | 3 short invocations per job (start, after plan, after approval) |

A 1 GiB baseline comes with 0.5 vCPU and can burst to 4× (per the MicroVM sizing table); burst above the baseline is billed per second. The KMS key (monthly fee), API Gateway, DynamoDB on-demand, SQS and SNS add their usual charges. The MicroVM image build runs on each change of `src/microvm-image/` (about 3 minutes).

## 🔒 Security Considerations

### Implemented

- All API methods use `AWS_IAM` authorization, JSON Schema validation (each command ≤ 4,000 characters), stage throttling and access logging.
- MicroVM execution role: only the three callback actions on `<workflow-function-arn>:*` (durable execution ARNs) and the sandbox log group.
- Workflow function: MicroVM data-plane actions on `*` (MicroVM IDs exist only after `RunMicrovm`), `iam:PassRole` on the execution role only, `lambda:PassNetworkConnector` on AWS-managed connectors only.
- Job commands run as uid 1000 with an empty environment and their own process group; the agent kills the group at the time limit.
- uid 1000 cannot reach `169.254.0.0/16` (metadata endpoint): policy routing installed by the agent, fail-closed when it is missing. Verified: no token (`curl` exit 7) while the internet stays reachable.
- `additionalOsCapabilities: ['ALL']` applies inside the VM boundary only; job commands run as a non-root user and do not get those capabilities. A command that gained root inside the MicroVM could remove the rule.
- The MicroVM endpoint is called only by the workflow with a 5-minute token scoped to port 8080. `autoResumeEnabled: false`.
- SNS uses a rotating customer managed KMS key; SQS uses SSE-SQS; both enforce TLS. Requesters cannot approve their own jobs.

### Not verified / intentionally out of scope

- **Egress**: the image uses the AWS-managed `INTERNET_EGRESS` connector (the agent must reach the Lambda API), so job commands reach the internet too (verified: `https://aws.amazon.com/` answered 200). Use a VPC connector with an egress firewall (see [claude-managed-agents-lambda-microvms](../claude-managed-agents-lambda-microvms/)) when commands must not.
- WAF on the API, an approver notification channel (approvers poll `GET /jobs/{id}`), and CMK encryption of durable execution data.

### CDK Nag

`test/compliance/cdk-nag.test.ts` runs AwsSolutions. Suppressions are narrowed with `appliesTo`: three AWS managed policies, the `:*` callback resource, `Resource::*` for the MicroVM data plane (on the workflow policy only), the AWS-managed network connector ARNs, the generated asset/log grants, COG4 and APIG3.

## 📋 Prerequisites

- An AWS account and Region with Lambda durable functions and Lambda MicroVMs, bootstrapped for CDK. The default is `ap-northeast-1`.
- A MicroVM base image ARN: `aws lambda-microvms list-managed-microvm-images` (set `microvm.baseImageArn` / `baseImageVersion` in `parameters/dev-params.ts`).
- Enough `Max allocated ARM_64 MicroVM memory` quota for concurrent jobs (1 GiB each by default).
- AWS CLI v2 with a `${PROJECT}-${ENV}` profile, Node.js 22+, `aws-cdk-lib` 2.276.0+, curl 7.75+ (`--aws-sigv4`) and `jq`. No Docker needed locally; the image is built by Lambda MicroVMs.

## 🚀 Deployment

```bash
cd infrastructure
npm install

export PROJECT=myproject
export ENV=dev

npm run bootstrap -w workspaces/lambda-durable-functions-microvms   # first time only
npm run diff -w workspaces/lambda-durable-functions-microvms
npm run stage:deploy:all -w workspaces/lambda-durable-functions-microvms
```

The first deployment took about 4 minutes, most of it the image build. Outputs: `ApiUrl`, `WorkflowFunctionName`, `WorkflowAliasArn`, `JobsTableName`, `MicrovmImageArn`, `MicrovmLogGroupName`, `WorkflowDlqUrl`.

Parameters (`parameters/dev-params.ts`): `job.planTimeoutMinutes` (10), `job.approvalTimeoutMinutes` (60), `job.applyTimeoutMinutes` (10), `job.heartbeatIntervalSeconds` (30), `workflow.invocationTimeoutSeconds` (300), `microvm.minimumMemoryInMiB` (1024), `alertEmails`.

## Usage

`scripts/test-api.sh` signs requests with the `${PROJECT}-${ENV}` profile (override with `AWS_PROFILE`).

```bash
cd infrastructure/workspaces/lambda-durable-functions-microvms

# 1. Submit. The plan writes a file; the apply reads it after the approval.
scripts/test-api.sh submit 'echo "planned at $(date -u +%T)" > plan.txt; cat plan.txt' 'cat plan.txt; echo applied' job-001

# 2. Wait for the plan (a few seconds). The MicroVM is SUSPENDED while waiting.
scripts/test-api.sh wait job-001 WAITING_APPROVAL
scripts/test-api.sh get job-001          # plan.output, sandboxState: SUSPENDED
scripts/test-api.sh microvm job-001      # state as Lambda MicroVMs reports it

# 3. Approve or reject as a different IAM principal (the requester gets 403)
AWS_PROFILE=<approver-profile> scripts/test-api.sh decide job-001 approve

# 4. Result
scripts/test-api.sh wait job-001 COMPLETED
scripts/test-api.sh get job-001          # apply.output, sandboxState: TERMINATED
```

Statuses: `SUBMITTED` → `PLANNING` → `WAITING_APPROVAL` → `DECISION_RECEIVED` → `APPLYING` → `COMPLETED`, or `REJECTED` / `EXPIRED` / `FAILED` with a `reason` (`PLAN_COMMAND_FAILED`, `APPLY_COMMAND_FAILED`, `PLAN_NO_RESPONSE`, `APPLY_NO_RESPONSE`, `PLAN_AGENT_ERROR`, `APPLY_AGENT_ERROR`, `WORKFLOW_ERROR`).

## 🧪 Testing Strategy

| Kind | File | What it covers |
|---|---|---|
| Workflow | `test/unit/sandbox-job-workflow.test.ts` | The real orchestration code on `LocalDurableTestRunner`: approve, reject, plan/apply command failure, agent-reported failure, step retry, no second MicroVM on replay, MicroVM that never starts, malformed agent result. Timeout branches (heartbeat/callback, approval) on a stub context |
| MicroVM control | `test/unit/microvm-sandbox.test.ts` | `RunMicrovm` parameters, idempotent suspend/resume/terminate, retries of the POST on 502 and network errors, no retry on 403 |
| Stack | `test/unit/lambda-durable-functions-microvms-stack.test.ts` | Image hooks and egress, execution role scope, workflow permissions, environment, alias and retained versions, API, alerts, `microvmLifetime()` limits |
| Snapshot | `test/snapshot/` | Full template and resource counts |
| Compliance | `test/compliance/cdk-nag.test.ts` | AwsSolutions |

```bash
cd infrastructure/workspaces/lambda-durable-functions-microvms
npx jest
```

The local runner (testing SDK 1.3.x) does not fire callback or heartbeat timeouts; those branches were confirmed on AWS (see below).

## 🛠️ Operations

- **Stopped executions leave the MicroVM behind.** `StopDurableExecution` skips `finally`. In the verification the MicroVM stayed `SUSPENDED` and the DynamoDB item stayed `WAITING_APPROVAL`; the EventBridge rule and the DLQ (one message) reported it. Terminate the MicroVM (`aws lambda-microvms terminate-microvm`) and fix the item when you stop an execution by hand. Otherwise only `maximumDurationInSeconds` ends it: in the verification, `suspendedDurationSeconds` (420 s) passed with the MicroVM still `SUSPENDED`, and it ended `MicroVM exceeded maximum lifetime.` 1,320 s after launch, as configured.
- **Deploys**: an image change creates a new image version, and new jobs use the latest active one. A function change moves the `live` alias; a job waiting on the old version finishes on it (verified).
- **Logs**: one stream per MicroVM, `<yyyy/mm/dd>[<image version>]<microvm id>`, with the agent's hook and phase lines.
- **Quota**: each running or suspended job holds MicroVM memory. A job waiting for approval holds its share until it ends.

## ✅ Deploy verification results

Verified on 2026-11-30 in ap-northeast-1 with the `dev` parameters, and with `planTimeoutMinutes: 1` / `approvalTimeoutMinutes: 2` for the timeout checks.

| Check | Result |
|---|---|
| Deployment | `CREATE_COMPLETE` in 251 s including the image build, first attempt |
| Submit → plan done → MicroVM suspended | 202, then the approval wait started 5.1 s after the execution started. `RunMicrovm` to `/run` hook 0.9 s, plan 1.7 s, `suspend-sandbox` step 0.16 s |
| Approve → apply → terminate | Execution succeeded 3.7 s after the decision; `resume` hook 0.24 s after `dispatch-apply` started. Three invocations of the workflow for the whole job |
| State across suspend/resume | A file in `/workspace` and a value in `/dev/shm` written by plan were read by apply |
| Requester approves own job | 403 |
| Reject | `REJECTED`; the suspended MicroVM was terminated without resuming |
| Plan exits 3 | `FAILED` / `PLAN_COMMAND_FAILED`, exit code and output recorded, MicroVM terminated |
| Plan longer than its limit (1 min) | Killed at 60.0 s, `timedOut: true`, `FAILED` / `PLAN_COMMAND_FAILED` |
| MicroVM terminated during the plan | `CallbackTimedOut` 90 s after the last heartbeat (78 s after termination), `FAILED` / `PLAN_NO_RESPONSE` |
| No decision (2 min) | `CallbackTimedOut` exactly 120 s after the wait started, `EXPIRED`, MicroVM terminated |
| Same `Idempotency-Key` and body / different body | 200 with the existing status / 409 |
| Deploy while a job waits for approval | The job (version 1) completed after the alias moved to version 2 |
| Job command environment | uid 1000, only the five variables listed above, `/proc/1/environ` denied, internet reachable |
| Metadata endpoint from a job command | Before the fix: an IMDSv2 token request succeeded and returned the execution role's temporary credentials (`Code: Success`, `ASIA…`). After: no token, connection refused (`curl` exit 7), internet still 200; apply and callbacks unaffected. iptables owner match and nftables failed in the MicroVM kernel; policy routing worked |
| `StopDurableExecution` while waiting | MicroVM left `SUSPENDED`, item left `WAITING_APPROVAL`, one DLQ message. `suspendedDurationSeconds` (420 s) did not end the explicitly suspended MicroVM; `maximumDurationInSeconds` (1,320 s) did (see Operations) |

## 🧹 Cleanup

```bash
# Running executions block function deletion; stop them and terminate their MicroVMs first
aws lambda list-durable-executions-by-function --function-name "<WorkflowFunctionName>" --statuses RUNNING --profile ${PROJECT}-${ENV}
aws lambda-microvms list-microvms --profile ${PROJECT}-${ENV}

npm run stage:destroy:all -w workspaces/lambda-durable-functions-microvms
```

In the verification, `destroy` removed the stack, the MicroVM image, the Lambda functions and the log groups; nothing with the `<project>-<env>-ldfm` prefix remained.

## 📚 References

### AWS documentation (checked 2026-11-30)

- [Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html) / [Best practices](https://docs.aws.amazon.com/lambda/latest/dg/durable-best-practices.html)
- [AWS Durable Execution SDK Developer Guide](https://docs.aws.amazon.com/durable-execution/)
- [Lambda MicroVMs](https://aws.amazon.com/lambda/lambda-microvms/) / [Launching MicroVMs and lifecycle hooks](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html) / [MicroVM images](https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html) / [Networking](https://docs.aws.amazon.com/lambda/latest/dg/microvms-networking.html)
- [AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/)

### Related architectures

- [lambda-durable-functions-approval](../lambda-durable-functions-approval/) — the approval workflow this pattern builds on
- [lambda-microvms-codex-appserver](../lambda-microvms-codex-appserver/) — MicroVM sessions driven by a control plane
- [claude-managed-agents-lambda-microvms](../claude-managed-agents-lambda-microvms/) — MicroVM workers behind a firewall-controlled egress

## 📄 License

See [LICENSE](../../LICENSE).

## 🏆 About This Reference Architecture

**Target level**: 300 (Intermediate)
