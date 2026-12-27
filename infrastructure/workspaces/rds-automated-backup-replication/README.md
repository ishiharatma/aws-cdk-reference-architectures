# RDS Automated Backup Replication (Tokyo → Osaka) - AWS CDK Reference Architecture

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 and ap-northeast-3 on 2026-12-25. See [Observed Results](#-observed-results).

An RDS for PostgreSQL instance in Tokyo (`ap-northeast-1`) whose **automated backups RDS itself replicates to Osaka** (`ap-northeast-3`), so the database can be restored to a point in time in the DR Region. A scheduled check publishes the replication state as metrics, and alarms fire when the replication stops, falls behind, or the source stops producing backups.

## 📑 Table of Contents

- [Architecture Overview](#️-architecture-overview)
- [Design Decisions & Best Practices](#-design-decisions--best-practices)
- [Observed Results](#-observed-results)
- [Cost](#-cost)
- [Security Considerations](#-security-considerations)
- [Prerequisites](#-prerequisites)
- [Deployment Guide](#-deployment-guide)
- [Testing Strategy](#-testing-strategy)
- [Customization](#️-customization)
- [Troubleshooting](#-troubleshooting)
- [Cleanup](#-cleanup)
- [References](#-references)

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
Stack 1 — DrKey (ap-northeast-3, deployed first)
  KMS key (rotation on, RETAIN) that encrypts the replicated automated backups

Stack 2 — Primary (ap-northeast-1, depends on Stack 1)
  VPC (isolated subnets only, no NAT) + flow logs
  RDS for PostgreSQL (encrypted with a primary-Region key)
    AutomaticBackupReplicationRegion   = ap-northeast-3
    AutomaticBackupReplicationKmsKeyId = Stack 1 key (crossRegionReferences)
    AutomaticBackupReplicationRetentionPeriod = N days
  EventBridge schedule (rate N minutes) → Lambda "replication check"
    rds:DescribeDBInstances (Tokyo) + rds:DescribeDBInstanceAutomatedBackups (Osaka)
    → PutMetricData: ReplicationHealthy / ReplicationLagMinutes / SourceBackupAgeMinutes
  CloudWatch alarms → SNS (KMS encrypted)
    unhealthy (missing data = breaching) / lag high / source stale / check errors
```

### Key Components

- **`DrKeyStack`** – the KMS key in the DR Region. A KMS key belongs to one Region, so the replicated backups need their own key there. It is retained on stack deletion because deleting it makes every replicated backup unreadable.
- **`PrimaryStack`** – the sample database and the replication settings, set on the L1 `CfnDBInstance` because `DatabaseInstance` has no property for them yet.
- **`ReplicationMonitoringConstruct`** – the scheduled check (`src/lambda/replication-check/`), its least-privilege role, and the four alarms.

## 🎯 Design Decisions & Best Practices

### 1. RDS native automated backup replication instead of AWS Backup cross-Region copy

**Decision**: let RDS replicate its own automated backups (snapshots and transaction logs) to the DR Region.

**Rationale**:
- ✅ Point-in-time restore in the DR Region, with a recovery point typically minutes old, instead of the last daily copy.
- ✅ Works where an AWS Backup cross-Region copy of an RDS snapshot can fail, for example with some option groups. Check the RDS and AWS Backup documentation for your engine.
- ✅ No backup plan or vault to manage for this database.

**Trade-offs**:
- ❌ RDS DB instances only (not Aurora; use Aurora Global Database or AWS Backup for Aurora), and only supported engines, versions and Region pairs.
- ❌ No vault lock or central backup policy. Use [aws-backup-cross-region](../aws-backup-cross-region/) when you need those, possibly alongside this pattern.

### 2. A scheduled check, because RDS raises no event when replication breaks

**Decision**: a Lambda function runs every N minutes, reads both Regions, and publishes metrics. Alarms watch the metrics.

**Rationale**:
- ✅ `ReplicationHealthy` uses `treatMissingData: breaching`, so a check that stops running (or fails before publishing) is reported like a broken replication instead of going silent.
- ✅ Lag and source age are separate alarms: a destination that keeps up with a source that stopped producing backups still alarms.
- ✅ While the source is stopped, only the registration is checked, so a planned stop does not page anyone.

**Trade-offs**:
- ❌ Detection is delayed by `checkIntervalMinutes × unhealthyChecks`.

### 3. Cross-Region reference for the key ARN

**Decision**: `crossRegionReferences: true` on both stacks. With this repository's CDK version the reference is synthesized as the CloudFormation intrinsic function `Fn::GetStackOutput`, which reads the output of the Osaka stack directly.

**Trade-offs**:
- ❌ The Tokyo stack depends on the output of the Osaka stack, so deploy Osaka first and delete it last. Older CDK versions implement the same option with SSM parameters and a custom resource.

### 4. The topic policy must allow CloudWatch explicitly

**Decision**: allow `sns:Publish` for `cloudwatch.amazonaws.com` in the topic policy.

**Rationale**:
- ✅ `enforceSSL: true` creates a topic policy that replaces the SNS default policy. Without the statement every alarm notification fails while the stack looks healthy.

### Well-Architected Framework Alignment

- **Reliability**: point-in-time recovery in a second Region; the monitoring itself fails loudly.
- **Security**: CMKs in both Regions, isolated subnets, IAM database authentication on, least-privilege check role.
- **Operational Excellence**: replication health is a metric with alarms, not something checked by hand.

## 📊 Observed Results

An empty PostgreSQL 17.9 `db.t4g.micro` with 20 GB:

| Item | Result |
| --- | --- |
| Creating the primary stack | about 14 minutes |
| Replication state after the stack completed | `pending`, then `replicating` within 3 minutes |
| Recovery point in Osaka | 11 to 17 minutes behind the current time, advancing in 5-minute steps |
| Restore in Osaka from the replicated backup | `available` 11 to 14 minutes after the request, encrypted with the DR key |
| Deleting the stacks | 2 min 39 s. The replicated backup stays in Osaka as `retained` |

- **The `unhealthy` alarm starts in ALARM.** Missing data is breaching and the first scheduled check runs later. It returned to OK 18 minutes after it was created, when the first scheduled checks had been evaluated.
- `ReplicationLagMinutes` compares the DR copy with the source's own latest restorable time, so it reads 0 when both are equally old. For the recovery point you would really get, use "behind now" of `check-replication.sh`.
- **Not tested**: comparing table contents after the restore, and behaviour with a write load.

## 💰 Cost

On-demand prices, 730 hours a month, with the default parameters:

| Item | Calculation | USD/month |
| --- | --- | --- |
| RDS `db.t4g.micro` (Tokyo) | $0.025 × 730 | 18.25 |
| RDS gp3 20 GB | 20 × $0.138 | 2.76 |
| KMS keys (2 Tokyo, 1 Osaka) | 3 × $1.00 | 3.00 |
| Custom metrics | 3 × $0.30 | 0.90 |
| Secrets Manager | 1 × $0.40 | 0.40 |
| Alarms | 4 × $0.10 | 0.40 |
| **Total** | | **about 25.7** |

The replication adds two costs that grow with the database: transfer from Tokyo to Osaka at $0.09 per GB, and backup storage in Osaka at $0.095 per GB-month. For a 100 GB first copy the transfer is $9.00. Running the sample costs about $0.03 per hour.

## 🔒 Security Considerations

- The check role can describe only the source instance and the replicated backups in the DR Region, and can publish metrics only to its own namespace (`cloudwatch:namespace` condition).
- The alarm topic is KMS-encrypted and denies non-TLS publishing; the key policy and the topic policy allow CloudWatch from this account only.
- cdk-nag (AwsSolutions) runs in `test/compliance/`. Suppressions are limited to the sample database (single-AZ, no deletion protection, default port, no secret rotation), the CDK cross-Region reference reader, and two wildcards of the check role (the replicated backup ARN, which RDS generates in the DR Region, and `cloudwatch:PutMetricData`, which has no resource-level permissions and is limited by the namespace condition), each with a reason.

## 📋 Prerequisites

- Node.js and npm, the AWS CLI, `jq` (for `check-replication.sh`), and a profile named `<project>-<env>`
- Both Regions allowed by your service control policies and bootstrapped for CDK

## 🚀 Deployment Guide

```bash
cd infrastructure
npm install
export PROJECT=<project>
export ENV=dev
npm run bootstrap -w workspaces/rds-automated-backup-replication   # both Regions, first time only
npm run stage:deploy:all -w workspaces/rds-automated-backup-replication

# Show the DR copy, how far it is behind, and the alarms
./workspaces/rds-automated-backup-replication/check-replication.sh --project ${PROJECT} --env ${ENV}
```

Edit `parameters/dev-params.ts` for the DR Region, retention and alarm thresholds. The sample thresholds are placeholders: set them from the RPO of your workload.

## 🧪 Testing Strategy

```bash
npm test -w workspaces/rds-automated-backup-replication
# needs boto3
python3 -m unittest discover -s workspaces/rds-automated-backup-replication/src/lambda/replication-check -p 'test_*.py'
```

- **Unit** (`test/unit/`): Regions and stack order, replication settings, isolated subnets, schedule, IAM namespace condition, alarm behaviour, parameter validation.
- **Snapshot** (`test/snapshot/`): both templates and resource counts (asset hash masked).
- **Compliance** (`test/compliance/`): cdk-nag AwsSolutions.
- **Python** (`src/lambda/replication-check/test_index.py`): the health evaluation, with no AWS calls.

## ⚙️ Customization

- **DR Region**: `destinationRegion`. RDS must support replication between the pair.
- **Retention**: `backupRetentionDays` (source) and `replicationRetentionDays` (DR), 1–35 days each.
- **Alarm sensitivity**: `checkIntervalMinutes`, `unhealthyChecks`, `maxLagMinutes`, `maxSourceAgeMinutes`.
- **Your own database**: pass your instance identifier and ARN to `ReplicationMonitoringConstruct`.

## 🔧 Troubleshooting

| Symptom | What to check |
| --- | --- |
| `cdk deploy --all` finds no stack | The stacks are inside a `cdk.Stage`. Use `stage:deploy:all`, which passes `'**'` |
| The DR copy stays `pending` | Normal for the first minutes. After that, check the DR key and that RDS supports the engine version for the Region pair |
| `source-stale` fires | The source produces no backups: check `BackupRetentionPeriod` and the instance status |

## 🧹 Cleanup

```bash
npm run stage:destroy:all -w workspaces/rds-automated-backup-replication
```

Deleting the stacks leaves two things in the DR Region, and both are billed: the replicated backup (status `retained`, until its retention period ends) and the KMS key (`RETAIN`). If you no longer need them, delete the backup first and then the key:

```bash
aws rds describe-db-instance-automated-backups --region ap-northeast-3 \
  --query "DBInstanceAutomatedBackups[?Status=='retained'].[DBInstanceIdentifier,DBInstanceAutomatedBackupsArn,KmsKeyId]"
aws rds delete-db-instance-automated-backup --region ap-northeast-3 --db-instance-automated-backups-arn <arn>
aws kms schedule-key-deletion --region ap-northeast-3 --key-id <key-arn> --pending-window-in-days 7
```

## 📚 References

- [Replicating automated backups to another AWS Region (Amazon RDS User Guide)](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_ReplicateBackups.html)
- [AWS::RDS::DBInstance (CloudFormation)](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-rds-dbinstance.html)
- Related: [aws-backup-cross-region](../aws-backup-cross-region/), [multi-region-dr-strategies](../multi-region-dr-strategies/)

## 📄 License

This project is licensed under the Apache License 2.0 - see the [LICENSE](../../LICENSE) file for details.

## 👥 Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](../../CONTRIBUTING.md) for details.

---

**Note**: This is a reference implementation. Always review and customize according to your specific requirements and organizational policies before deploying to production.
