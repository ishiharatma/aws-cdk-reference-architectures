*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

# cdk deploy rollback triggers: roll a deployment back when a CloudWatch alarm fires - AWS CDK Reference Architecture

![Level 300](https://img.shields.io/badge/Level-300-blue)
![AWS CDK](https://img.shields.io/badge/AWS%20CDK-2.276-blue)
![CDK CLI](https://img.shields.io/badge/CDK%20CLI-2.1146%2B-blue)
![AWS CloudFormation](https://img.shields.io/badge/AWS%20CloudFormation-Rollback%20Triggers-E7157B)

CloudFormation can watch up to five CloudWatch alarms while it creates or updates a stack, and for a set time afterwards, and roll the whole operation back if one of them goes to `ALARM`. Since aws-cdk CLI 2.1146.0, `cdk deploy` sets this with two options:

```bash
cdk deploy MyStack --rollback-trigger-alarm-arns <alarm-arn-1> --rollback-trigger-alarm-arns <alarm-arn-2> --monitoring-time-minutes 15
```

This workspace is a test bench for those options. A canary Lambda function is deployed with the triggers; you deploy a broken version of it on purpose and watch CloudFormation roll the stack back, once while the operation is still running and once during the monitoring time after it. A script runs each scenario and says whether the stack behaved as expected.

> **Deploy-verified** in ap-northeast-1 on 2026-12-29 with aws-cdk-lib 2.276.0 and CLI 2.1146.0. See [Observed results](#-observed-results). Rows marked "source" below were read from the aws-cdk 2.1152.0 source.

![Architecture](./overview.drawio.svg)

## 📑 Table of Contents

- [What the two options do](#-what-the-two-options-do)
- [Architecture Overview](#️-architecture-overview)
- [Design Decisions](#-design-decisions)
- [Scenarios](#-scenarios)
- [Observed results](#-observed-results)
- [Cost](#-cost)
- [Security Considerations](#-security-considerations)
- [Prerequisites](#-prerequisites)
- [Deployment](#-deployment)
- [Testing Strategy](#-testing-strategy)
- [Troubleshooting and Limits](#-troubleshooting-and-limits)
- [Cleanup](#-cleanup)
- [References](#-references)

## 🔎 What the two options do

Checked against the [CDK CLI reference](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-deploy.html), the [CloudFormation user guide](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-rollback-triggers.html), the [`RollbackConfiguration` API reference](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_RollbackConfiguration.html) and the source of aws-cdk 2.1152.0 (`lib/cli/cli.js`, toolkit-lib `util/cloudformation.ts` and `deploy-stack.ts`).

| Topic | Behaviour | Source |
|---|---|---|
| First CLI version | `--rollback-trigger-alarm-arns` is in aws-cdk **2.1146.0** and later; 2.1145.0 does not have it | npm packages |
| Number of alarms | At most 5; more fails after synthesis and the account lookup, before CloudFormation is called (same for a bad ARN or a monitoring time over 180) | CLI docs, toolkit source |
| More than one alarm | **Repeat the option for every ARN.** With `--rollback-trigger-alarm-arns A B` only `A` is saved; `B` is dropped without an error or a warning, and CloudFormation never looks at it | CLI source (`nargs: 1`), seen in this deployment test |
| Alarm type | Every ARN is sent as `AWS::CloudWatch::Alarm`. CloudFormation also accepts composite alarms, but the CLI has no way to say so (the toolkit API does) | CLI docs, source |
| ARN format | Checked against `arn:<partition>:cloudwatch:<region>:<account>:alarm:<name>` before deploying | toolkit source |
| `--monitoring-time-minutes` | Whole number 0-180; default 0 = watch only while the operation runs. If you leave it out, a value saved by an earlier deployment stays in effect. Without `--rollback-trigger-alarm-arns` the CLI stops with an error before synthesis | CLI docs, source, run locally |
| `none` | `--rollback-trigger-alarm-arns none` (a single value, any case) sends an empty trigger list, which removes the saved triggers. The saved **monitoring time stays**: add `--monitoring-time-minutes 0`, or every later deployment still waits for it with nothing to watch | CLI docs, source, seen in this deployment test |
| Option left out | The CLI sends no rollback configuration, and CloudFormation **keeps using the triggers saved on the stack** | CLI source, API reference |
| Unchanged stack | `cdk deploy` skips a stack whose template and rollback configuration are unchanged. A change of only the rollback configuration **is applied**: the stack goes through an update, waits for the monitoring time and saves the new triggers | toolkit source, seen in this deployment test |
| `cdk.json` | Not read from `cdk.json`: the CLI takes both values only from the command line | CLI source (`args.rollbackTriggerAlarmArns`), not mentioned in the docs |
| Several stacks | The options apply to **every stack the command selects** | CLI source |
| `INSUFFICIENT_DATA` | Never rolls back. An alarm that must fire when data stops has to treat missing data as `breaching` | CloudFormation user guide |
| Missing alarm | The whole stack operation fails and rolls back | CloudFormation user guide, API reference |
| Old resources | During an update, resources being replaced are deleted only after the monitoring time ends without an alarm | CloudFormation user guide |
| `--express` | Not documented together. Express mode turns automatic rollback off by default, so this pattern's script does not use it | CLI docs |

## 🏗️ Architecture Overview

### Key Components

| Resource | Stack | Purpose |
|---|---|---|
| Canary Lambda (Python, arm64) | canary-app | Succeeds every minute; throws on every call when `FAILURE_MODE=error` |
| EventBridge rule (`rate(1 minute)`) | canary-app | Invokes the canary; disabled when `failureMode=stop` |
| `Custom::DeploymentDelay` + its Lambda | canary-app | Sleeps `deployDelaySeconds` after the canary has been updated, to keep the operation in progress |
| Errors alarm | alarms | `Errors >= 1` in one minute, missing data **not** breaching |
| Heartbeat alarm | alarms | `Invocations < 1` for 3 minutes, missing data **breaching** |

### Stacks

| Stack (`<project>-<env>-rollback-triggers-…`) | Construct id | Deployed with triggers? |
|---|---|---|
| `…-alarms` | `<Project>Alarms` | No |
| `…-canary-app` | `<Project>CanaryApp` | Yes |

## 🎯 Design Decisions

### 1. The alarms live in their own stack

CloudFormation fails the operation when a trigger alarm does not exist, so the alarms must exist before the canary stack is created. They refer to the canary by its physical function name, so the two stacks share no export: the canary stack can be rolled back without touching the alarms, and the alarms stack is never deployed with trigger options. Because the options apply to every selected stack, the script always selects one stack (`'**/*CanaryApp'` or `'**/*Alarms'`).

### 2. Two alarms, two `treatMissingData` settings

- **Errors** detects a broken release within a minute or two. A minute without any invocation is not an error, so missing data is `notBreaching`.
- **Heartbeat** detects "nothing runs at all" (here: the schedule is disabled). Without data the alarm would stay in `INSUFFICIENT_DATA`, which CloudFormation ignores, so missing data is `breaching`. It needs 3 breaching minutes in a row (validated as at least 3): with a 1-minute schedule, a single invocation can land in the next period and a 1-period heartbeat alarm would flap.

### 3. A custom resource that only waits

Updating one Lambda function takes seconds, which is shorter than the time an alarm needs to go to `ALARM` (the failed invocation, the metric, then the alarm evaluation). `Custom::DeploymentDelay` depends on the canary and its schedule, so it runs after them and sleeps `deployDelaySeconds` (0-600) while the broken version is already live; this stands in for a slow ECS rolling update. Its handler answers CloudFormation itself and always answers, even on a bad value, so a mistake cannot leave the stack waiting for the one-hour custom resource timeout. On rollback CloudFormation sends it the old properties, so it waits again with the old delay (normally 0).

### 4. What a test changes is CDK context, not parameters

`failureMode` (`none` / `error` / `stop`), `deployDelaySeconds` and `revision` change on every test deployment, so they are passed with `-c` and validated in `lib/canary-settings.ts`. The script sets a new `revision` on every run so that the template always changes and `cdk deploy` never skips the stack.

## 🧪 Scenarios

Run them in this order. Each one first waits until both alarms are `OK` (the docs do not say what happens when an alarm is already in `ALARM` at the start).

| # | Command | Canary | Trigger options | Expected |
|---|---|---|---|---|
| 0 | `baseline` | healthy | `none` (clears saved triggers) | deploys |
| 1 | `deploy-time` | `error`, delay 240 s | both alarms, monitoring 0 | rollback while `UPDATE_IN_PROGRESS` |
| 2 | `monitoring` | `error`, no delay | both alarms, monitoring 15 min | rollback during the monitoring time |
| 3 | `missing-data` | `stop`, no delay | both alarms, monitoring 15 min | rollback by the Heartbeat alarm (missing data = breaching) |
| 4 | `persisted` | `error`, delay 240 s | **left out** | rollback, because CloudFormation keeps the triggers saved by 1-3 |
| 5 | `control` | `error`, delay 240 s | `none` | **no** rollback; the canary stays broken |
| 6 | `baseline` | healthy | `none` | restores the canary |

```bash
cd infrastructure/workspaces/cdk-deploy-rollback-triggers
export PROJECT=myproj ENV=dev   # profile: myproj-dev (override with PROFILE=...)
./scripts/rollback-scenario.sh baseline
./scripts/rollback-scenario.sh deploy-time
./scripts/rollback-scenario.sh monitoring
./scripts/rollback-scenario.sh missing-data
./scripts/rollback-scenario.sh persisted
./scripts/rollback-scenario.sh control
./scripts/rollback-scenario.sh baseline
./scripts/rollback-scenario.sh status   # saved rollback configuration, alarm states, canary mode
```

A scenario passes when, for a rollback, `cdk deploy` exits non-zero, the stack ends in `UPDATE_ROLLBACK_COMPLETE` and the canary is back to `FAILURE_MODE=none`; for `control`, `cdk deploy` succeeds and the canary keeps the broken mode. The script also prints the rollback events with their reasons. `DELAY` and `MONITORING` override the 240 s delay and the 15-minute monitoring time.

The commands the script runs look like this:

```bash
ARNS=$(aws cloudformation describe-stacks --stack-name myproj-dev-rollback-triggers-alarms \
  --query "Stacks[0].Outputs[?OutputKey=='RollbackTriggerAlarmArns'].OutputValue" --output text)

npx cdk deploy '**/*CanaryApp' -c project=myproj -c env=dev --profile myproj-dev \
  -c failureMode=error -c deployDelaySeconds=0 -c revision=r2 \
  --require-approval never \
  $(printf -- '--rollback-trigger-alarm-arns %s ' $ARNS) --monitoring-time-minutes 15
```

## 📊 Observed results

| Test | Result |
|---|---|
| `deploy-time`: broken canary, 240 s delay | Rollback 92 s after the update started (about 150 s in a second run), while the custom resource was still waiting; `UPDATE_ROLLBACK_COMPLETE` 14 s later |
| `monitoring`: broken canary, no delay | The resources were done in 16 s; rollback 76 s later, during the monitoring time |
| `missing-data`: schedule stopped | Rollback by the heartbeat alarm 9 min 4 s after the update started |
| `persisted`: option left out | Rollback after 92 s; the triggers of the earlier deployment were still saved |
| `control`: `none` | No rollback, although the errors alarm was in ALARM; the canary stayed broken |
| Event on the stack | `UPDATE_ROLLBACK_IN_PROGRESS` with `The following CloudWatch Alarms were in ALARM state: <alarm name>` |
| What `cdk deploy` does during the monitoring time | It waits. With no alarm it returns only after the full monitoring time (10 min 24 s for a 10-minute setting) and prints nothing new meanwhile; after a rollback it exits with 1 and `UPDATE_ROLLBACK_COMPLETE` |
| How often CloudFormation looks | About every 30 s (`DescribeAlarms` calls in CloudTrail); it reacted 5 to 30 s after the alarm changed |

- **Give each ARN its own `--rollback-trigger-alarm-arns`.** The first version of the script passed both ARNs after one option. Only the errors alarm was saved, the heartbeat alarm went to ALARM during the monitoring time, and the broken deployment still succeeded. The script now prints the number of saved triggers.
- **Missing data is noticed late.** The heartbeat alarm needs 3 empty minutes, but went to ALARM only about 8 minutes after the last invocation, because CloudWatch also looks at older data points. A 10-minute monitoring time leaves little margin, so the default is 15.
- **Not tested**: an alarm that is already in ALARM at the start, composite alarms, more than two alarms, and `--express`.

## 💰 Cost

Two standard-resolution CloudWatch alarms (billed per alarm per month), about 44,000 canary invocations a month at 128 MB (usually inside the Lambda free tier), a few delay-function invocations per test, and log storage for 7 days. Remove the stacks after testing. See the [CloudWatch](https://aws.amazon.com/cloudwatch/pricing/) and [Lambda](https://aws.amazon.com/lambda/pricing/) pricing pages for current prices.

## 🔒 Security Considerations

- Each Lambda function has its own role that can only write to its own log group (the `:*` on the log group ARN is acknowledged in the CDK Nag test).
- The alarms have no actions; only CloudFormation reads their state. CloudFormation reads them with the credentials of the deployment (for CDK, the bootstrap CloudFormation execution role).
- The canary handles no data. `failureMode=error` only raises an exception.

## 📋 Prerequisites

- aws-cdk CLI **2.1146.0 or later** (the script checks `npx cdk --version`)
- A bootstrapped account and a profile named `<project>-<env>` (or set `PROFILE`)
- AWS CLI v2 for the script

## 🚀 Deployment

```bash
cd infrastructure && npm ci          # dependencies of all workspaces
cd workspaces/cdk-deploy-rollback-triggers
PROJECT=myproj ENV=dev ./scripts/rollback-scenario.sh baseline
```

Using it in your own pipeline: deploy the alarms first, then run `cdk deploy <app stack> --rollback-trigger-alarm-arns ...` for the application stack only. Pass the same list on every deployment (or rely on the saved triggers and pass `none` when you want them gone); a change of only the trigger options is applied too.

## 🧪 Testing Strategy

```bash
npm test                    # unit + snapshot + compliance
npm run test:unit           # settings validation, resources, ordering, alarm settings
npm run test:snapshot       # alarms stack, canary stack per failure mode
npm run test:compliance     # CDK Nag AwsSolutions on both stacks, every failure mode
```

## 🔧 Troubleshooting and Limits

| Symptom | Cause |
|---|---|
| The option is not recognised | CLI older than 2.1146.0 |
| `--monitoring-time-minutes requires --rollback-trigger-alarm-arns` | Monitoring time given alone |
| A plain `cdk deploy` rolls back although no trigger option was given | Triggers saved by an earlier deployment; pass `--rollback-trigger-alarm-arns none` |
| The deployment never rolls back although the alarm shows no data | The alarm is in `INSUFFICIENT_DATA`; treat missing data as `breaching` |
| The alarms stack was rolled back too | It was selected together with the app stack (for example `--all`) |
| Every deployment waits for minutes after all resources are done | A saved monitoring time; `none` does not reset it. Pass `--rollback-trigger-alarm-arns none --monitoring-time-minutes 0` |
| Only the first alarm causes a rollback | Several ARNs after one `--rollback-trigger-alarm-arns`; repeat the option for each ARN |

## 🧹 Cleanup

```bash
npx cdk destroy '**' -c project=myproj -c env=dev --profile myproj-dev
```

## 📚 References

- [cdk deploy (AWS CDK CLI reference)](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-deploy.html)
- [Roll back your CloudFormation stack on alarm breach with rollback triggers](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-rollback-triggers.html)
- [RollbackConfiguration (CloudFormation API reference)](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_RollbackConfiguration.html)
