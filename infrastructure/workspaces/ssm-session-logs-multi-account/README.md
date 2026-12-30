# SSM-SESSION-LOGS-MULTI-ACCOUNT — Session Manager logs of every account in one Log Archive account

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **Not deploy-verified.** Tests, cdk-nag, `cdk validate` (offline) and cfn-lint pass, but the pattern has not been deployed to an AWS organization yet.

## Introduction

Session Manager writes its logs in the account where the session runs. This pattern collects them from all accounts of an AWS organization in a Log Archive account, through Amazon S3, through CloudWatch Logs, or through both.

It is a CDK implementation of the design in [this DevelopersIO article](https://dev.classmethod.jp/articles/ssm-session-manager-logs-multi-account/) (Japanese), which uses Terraform and CloudFormation.

This architecture demonstrates:

- Distributing the Session Manager preferences to every account with a service-managed StackSet whose template is a CDK stack
- An organization-wide bucket policy that still limits each account to its own prefix
- CloudWatch Logs centralization with a delegated administrator, and the order in which its parts must exist
- One CDK app that deploys to two accounts

## 📑 Table of Contents

- [Architecture Overview](#architecture-overview)
- [Design Decisions & Best Practices](#design-decisions--best-practices)
- [Cost Optimization](#cost-optimization)
- [Security Considerations](#security-considerations)
- [Prerequisites](#prerequisites)
- [Deployment Guide](#deployment-guide)
- [Testing Strategy](#testing-strategy)
- [Customization](#customization)
- [Troubleshooting](#troubleshooting)
- [References](#references)

## Architecture Overview

![Architecture Diagram](overview.drawio.svg)

### Key Components

| Stack | Account | Resources |
| --- | --- | --- |
| `OrganizationSetup` | Management | Service-linked role `AWSServiceRoleForObservabilityAdmin` (CloudWatch Logs delivery only) |
| `LogArchive` | Log Archive | S3 bucket with its access log bucket, central log group, centralization rule and service-linked role `AWSServiceRoleForObservabilityAdmin_LogsCentralization` |
| `Distribution` | Management | StackSet |
| StackSet instances | Each member account and Region | Preferences document `SSM-SessionManagerRunShell`, log group `/ssm/session-logs`, managed policy for the instance roles |

SSM Agent on the instance delivers the logs with the permissions of the **instance role**. Neither the user who starts the session nor the Systems Manager service writes them.

### Architecture Characteristics

| Characteristic | Value | Rationale |
| --- | --- | --- |
| Availability | Regional managed services | No servers to run |
| Scalability | New accounts are covered automatically | StackSet automatic deployment on the target OUs |
| Security | Logs leave the account they describe | An administrator of a member account cannot change the central copy |
| Cost | Usage-based | See [Cost Optimization](#cost-optimization) |

## Design Decisions & Best Practices

### 1. S3, CloudWatch Logs, or both

| | S3 (`s3`) | CloudWatch Logs (`cloudWatchLogs`) |
| --- | --- | --- |
| Path | Agent uploads straight to the Log Archive account | Agent writes locally, a centralization rule copies |
| When | At the end of the session | Streamed during the session |
| Search | Athena or download | Logs Insights, metric filters |
| Copy in the member account | None | Yes, 90 days by default |
| Organization setup | None | Trusted access, delegated administrator, two service-linked roles |
| Price (Tokyo) | $0.025/GB-month | $0.76/GB ingestion, $0.033/GB-month in both accounts |

Choose S3 for cheap long-term storage and CloudWatch Logs for searches and alerts. `dev-params.ts` enables both; delete one block to use only the other.

### 2. A StackSet for the preferences

**Decision**: A service-managed StackSet deploys the preferences, created from a normal CDK stack (`MemberAccountStack`).

**Rationale**:

- ✅ Session Manager reads its preferences from one document per account and Region, so every combination needs a copy
- ✅ Accounts that join the OU later get the document without a deployment
- ✅ Member accounts need no CDK bootstrap: the template has no assets and is passed inline
- ✅ `AWS::AccountId` and `AWS::Region` in the template give each account its own S3 prefix

**Trade-offs**:

- ❌ StackSets does not deploy to the management account. Create the document there yourself if you run instances in it
- ❌ An account that already has `SSM-SessionManagerRunShell` fails. The failure tolerance is 0, so the operation stops and shows it
- ❌ Automatic deployment ignores the account filter, so the parameters reject `accountIds` together with `autoDeployment`

### 3. Each account writes only under its own prefix

The bucket policy has to accept instance roles that do not exist yet, so it allows every principal of the organization. With only that condition, any account could write under the prefix of another one. The policy therefore uses a variable in the resource:

```typescript
resources: [this.bucket.arnForObjects('${aws:PrincipalAccount}/*')],
conditions: { StringEquals: { 'aws:PrincipalOrgID': props.organizationId } },
```

S3 Block Public Access stays on. S3 does not treat a policy as public when `aws:PrincipalOrgID` has a fixed value.

### 4. Destinations before the preferences

A centralization rule copies only events that arrive after it was created. The stacks depend on each other in the order `OrganizationSetup` → `LogArchive` → `Distribution`, so no session is logged before its destination is ready.

The central log group is created explicitly as well. CloudWatch would create it by itself, but without a retention period.

### 5. The Log Archive account is not a target with CloudWatch Logs

The source log groups and the central log group have the same name, so the StackSet would fail in the Log Archive account. It is excluded with the filter type `DIFFERENCE`. Sessions on instances in that account use its own preferences. With S3 delivery alone, the account is included.

### 6. Encryption without a customer managed key

The bucket uses SSE-S3 and the log groups use the default encryption. With a customer managed key, every instance role in the organization would also need permissions on a KMS key of another account. For the same reason, `cloudWatchEncryptionEnabled` is `false`: `true` demands a customer managed key on the log group.

### 7. Well-Architected Framework Alignment

| Pillar | Implementation |
| --- | --- |
| **Operational Excellence** | Everything is distributed from one app; `check-session-logs.sh` checks the delivery |
| **Security** | Central copy in a separate account, prefix per account, TLS only, versioning, access logs |
| **Reliability** | StackSet stops at the first failure; ordered stacks prevent gaps |
| **Performance Efficiency** | Managed services, no log forwarders |
| **Cost Optimization** | Each delivery method is optional; retention on every bucket and log group |
| **Sustainability** | Logs expire; short retention for the local copy |

## Cost Optimization

### Estimated Monthly Costs (ap-northeast-1)

Prices are those listed in the DevelopersIO article (December 2026). The storage figures are the steady state after three years and ignore the compression that CloudWatch Logs applies, so they are upper bounds.

#### Development (1 GB of logs per month)

```
S3 storage:               $0.90  (1 GB × 36 months × $0.025)
CloudWatch Logs ingestion: $0.76  (1 GB × $0.76)
Source log groups:         $0.10  (1 GB × 3 months × $0.033)
Central log group:         $1.19  (1 GB × 36 months × $0.033)
------------------------------------------------------------
Total: S3 only $0.90 / CloudWatch Logs only $2.05 / both $2.95
```

#### Production (50 GB of logs per month)

```
S3 storage:                $45.00  (50 GB × 36 months × $0.025)
CloudWatch Logs ingestion: $38.00  (50 GB × $0.76)
Source log groups:          $4.95  (50 GB × 3 months × $0.033)
Central log group:         $59.40  (50 GB × 36 months × $0.033)
------------------------------------------------------------
Total: S3 only $45.00 / CloudWatch Logs only $102.35 / both $147.35
```

S3 requests and access logs are not included. The first centralized copy is [free of charge](https://aws.amazon.com/about-aws/whats-new/2025/09/amazon-cloudwatch-cross-account-cross-region-log-centralization); each additional copy, including a backup Region, costs $0.05/GB. StackSets and the preferences document have no charge.

### Cost Optimization Strategies

1. **Use both methods with a short central retention**: with `centralRetentionDays: 90`, the central log group in the production example costs $4.95 instead of $59.40, and S3 keeps the three years.
2. **Leave out CloudWatch Logs** if nobody searches the logs regularly: saves $102.35 in the production example.

## Security Considerations

### Access control

- The bucket policy grants `s3:PutObject`, `s3:PutObjectAcl` and `s3:GetEncryptionConfiguration`. It grants no read access to member accounts.
- AWS documents `s3:PutObjectAcl` as required for a bucket of another account. ACLs are disabled on this bucket, so the permission cannot open an object to anyone.
- The Log Archive account owns every object (`BucketOwnerEnforced`).
- The instance policy is limited to the prefix and the log group of its own account and Region.

### What this pattern does not cover

- **Session logs contain what was typed and shown**, including secrets. Limit read access to the Log Archive account.
- **Port forwarding and SSH sessions are not logged.** Session Manager only sees an encrypted or raw stream there.
- **A member account administrator can still change or delete the preferences document**, or remove the instance policy. A service control policy like this one protects the document (not tested):

```json
{
  "Effect": "Deny",
  "Action": ["ssm:CreateDocument", "ssm:UpdateDocument", "ssm:UpdateDocumentDefaultVersion", "ssm:DeleteDocument"],
  "Resource": "arn:aws:ssm:*:*:document/SSM-SessionManagerRunShell",
  "Condition": { "ArnNotLike": { "aws:PrincipalArn": "arn:aws:iam::*:role/stacksets-exec-*" } }
}
```

### CDK Nag Compliance

`npm run test:compliance` runs `AwsSolutionsChecks` on all stacks and on the member account stack. Two findings are acknowledged, each with a reason: the access log bucket has no access log of its own (`S1`), and the instance policy has wildcards for object keys, stream names and `logs:DescribeLogGroups` (`IAM5`).

## Prerequisites

- An AWS organization with **all features** enabled, and a Log Archive account
- AWS CLI v2, Node.js 22 or later, AWS CDK 2.x
- A profile named `<PROJECT>-<ENV>` with administrator permissions in the **management account**
- Both accounts bootstrapped, with the Log Archive account trusting the management account:

```bash
# Management account
npx cdk bootstrap aws://<management>/ap-northeast-1 --profile example-dev

# Log Archive account, with a profile of that account
npx cdk bootstrap aws://<log-archive>/ap-northeast-1 --profile <log-archive-profile> \
  --trust <management> \
  --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess
```

### Organization settings

CloudFormation has no resource types for these settings, so set them once from the management account:

```bash
# StackSets
aws cloudformation activate-organizations-access --profile example-dev

# CloudWatch Logs delivery only
aws organizations enable-aws-service-access \
  --service-principal observabilityadmin.amazonaws.com --profile example-dev
aws organizations register-delegated-administrator --account-id <log-archive> \
  --service-principal observabilityadmin.amazonaws.com --profile example-dev
```

If you enable them in the CloudWatch console instead, the console creates the service-linked roles too. Set `createManagementServiceLinkedRole` and `createCentralizationServiceLinkedRole` to `false` for the roles that exist:

```bash
aws iam get-role --role-name AWSServiceRoleForObservabilityAdmin --profile example-dev
aws iam get-role --role-name AWSServiceRoleForObservabilityAdmin_LogsCentralization --profile <log-archive-profile>
```

### Existing preferences documents

The deployment fails in accounts that already have the document, for example because someone saved the preferences in the console. Check each member account and Region:

```bash
aws ssm get-document --name SSM-SessionManagerRunShell --query Content --output text --profile <member-profile>
```

`InvalidDocument` is the good answer. Otherwise save the output, move the settings you want to keep to `session` in the parameters, and delete the document. Sessions in that account use the defaults, without logging, until the StackSet has run.

## Deployment Guide

### 1. Configure

This is a public repository, so the IDs come from environment variables:

```bash
export PROJECT=example ENV=dev
export CDK_DEFAULT_REGION=ap-northeast-1
export ORGANIZATION_ID=o-xxxxxxxxxx
export MANAGEMENT_ACCOUNT_ID=111111111111
export LOG_ARCHIVE_ACCOUNT_ID=222222222222
export TARGET_OU_IDS=ou-xxxx-xxxxxxxx      # comma-separated; r-xxxx for the whole organization
export TARGET_ACCOUNT_IDS=333333333333     # optional: only these accounts, no automatic deployment
```

Start with one test account in `TARGET_ACCOUNT_IDS`. Everything else is in `parameters/dev-params.ts`.

### 2. Deploy

```bash
cd infrastructure
npm ci
npm run stage:deploy:all -w workspaces/ssm-session-logs-multi-account
```

### 3. Attach the instance policy

The StackSet creates the managed policy `<PROJECT>-<ENV>-ssm-session-logs-<Region>` in every member account. **Nothing is logged for an instance until its role has this policy**, in addition to `AmazonSSMManagedInstanceCore`:

```bash
aws iam attach-role-policy --role-name <instance-role> \
  --policy-arn arn:aws:iam::<member>:policy/example-dev-ssm-session-logs-ap-northeast-1 --profile <member-profile>
```

Instances in private subnets also need a route to S3 and CloudWatch Logs (VPC endpoints or a NAT gateway).

### 4. Verify

Start a session in a member account, run a command, and end the session. Then:

```bash
cd workspaces/ssm-session-logs-multi-account
./check-session-logs.sh --project example --env dev \
  --profile <log-archive-profile> --source-account 333333333333
```

The script is read-only. It shows the newest objects of the source account, the health of the centralization rule and the newest central log streams, and exits with 1 if one of them is missing. To see which accounts deliver logs, run this in Logs Insights on the central log group:

```
stats count(*) by @aws.account, @aws.region
```

### 5. Clean up

Detach the instance policy from all roles first; IAM does not delete an attached policy.

```bash
npm run stage:destroy:all -w workspaces/ssm-session-logs-multi-account   # in infrastructure/
```

- `isAutoDeleteObject` is `true` in `bin/`, because this is a sample: **the logs are deleted with the stack**. Set it to `false` for real audit logs.
- The service-linked roles stay, because other CloudWatch features use them. Set both `create...ServiceLinkedRole` parameters to `false` before you deploy again.
- The organization settings stay as well.

## Testing Strategy

```
test/
├── unit/         # Bucket policy, centralization rule, StackSet targets, member template
├── validation/   # Parameter checks and their boundaries
├── compliance/   # cdk-nag
└── snapshot/     # All templates for both methods, S3 only, CloudWatch Logs only
```

```bash
npm test -w workspaces/ssm-session-logs-multi-account
npm run test:snapshot:update -w workspaces/ssm-session-logs-multi-account
```

The StackSet carries the member template as a string. The tests parse it, so its resources are checked like those of any other stack.

`.github/workflows/cdk-ci-workspace.yml` runs the tests for every pull request that changes the workspace.

## Customization

### One delivery method

Delete the `s3` or the `cloudWatchLogs` block in `parameters/dev-params.ts`. The buckets, log groups, permissions and preferences follow.

### Only some OUs may write to the bucket

```typescript
s3: {
  expirationDays: 1095,
  principalOrgPaths: ['o-xxxxxxxxxx/r-xxxx/ou-xxxx-xxxxxxxx/*'],
},
```

### More Regions

```typescript
targets: { ..., regions: ['ap-northeast-1', 'us-east-1'] },
```

The bucket and the central log group stay in the home Region. Bootstrapping the other Regions is not necessary.

### Session settings

`session` sets the idle timeout (1-60 minutes), the maximum duration (1-1440 minutes) and a Linux shell profile for all accounts.

## Troubleshooting

### Issue: the StackSet operation fails in one account

**Symptoms**: `Distribution` rolls back, and the StackSet operation reports that the document or the log group already exists.

**Solutions**: see [Existing preferences documents](#existing-preferences-documents). To find the account:

```bash
aws cloudformation list-stack-instances --stack-set-name example-dev-ssm-session-logs \
  --query 'Summaries[?Status!=`CURRENT`].[Account,Region,StatusReason]' --profile example-dev
```

### Issue: a session works, but no log arrives

1. The instance role has the instance policy.
2. The instance reaches S3 and CloudWatch Logs.
3. S3 receives the log only after the session has ended.
4. The session was a shell session, not port forwarding or SSH.
5. `/var/log/amazon/ssm/errors.log` on the instance names the failed call.

### Issue: logs are in the member account but not in the Log Archive account

`check-session-logs.sh` prints the health of the rule. `TRUSTED_ACCESS_NOT_ENABLED` means that the organization settings are missing. If the rule is healthy, compare the time of the events with the creation of the rule: older events are not copied. Also check that no other centralization rule already covers the log group.

### Issue: creating a service-linked role fails

The role exists. Set the matching `create...ServiceLinkedRole` parameter to `false`.

### Issue: the centralization rule is refused

The Log Archive account is not registered as a delegated administrator, or trusted access is off.

## References

- [Session Manager logs of multiple accounts (DevelopersIO, Japanese)](https://dev.classmethod.jp/articles/ssm-session-manager-logs-multi-account/)
- [IAM role with permissions for Session Manager, S3 and CloudWatch Logs](https://docs.aws.amazon.com/systems-manager/latest/userguide/getting-started-create-iam-instance-profile.html)
- [Session document schema](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-schema.html)
- [Session logs of multiple accounts in one bucket (AWS re:Post)](https://repost.aws/knowledge-center/ssm-s3-bucket-logging-multiple-accounts)
- [Cross-account cross-Region log centralization](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CloudWatchLogs_Centralization.html)
- [Service-linked roles for CloudWatch](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/using-service-linked-roles.html)
- [StackSets automatic deployments](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/stacksets-orgs-manage-auto-deployment.html)
- [The meaning of "public" for S3 bucket policies](https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html)
- [ec2-ssm-session-manager](../ec2-ssm-session-manager/README.md): a single account with an instance to connect to

---

**Architecture Level**: 300
