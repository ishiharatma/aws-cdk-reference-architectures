# RDS Automated Backup Replication (Tokyo → Osaka) - AWS CDK Reference Architecture

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **Status: draft.** The templates synthesize and the tests pass, but this pattern has not been deployed yet.
> There is no architecture diagram yet.

An RDS for PostgreSQL instance in Tokyo (`ap-northeast-1`) whose **automated backups RDS itself replicates to Osaka** (`ap-northeast-3`), so the database can be restored to a point in time in the DR Region. A scheduled check publishes the replication state as metrics, and alarms fire when the replication stops, falls behind, or the source stops producing backups.

## 📑 Table of Contents

- [Architecture Overview](#️-architecture-overview)
- [Design Decisions & Best Practices](#-design-decisions--best-practices)
- [Security Considerations](#-security-considerations)
- [Deployment Guide](#-deployment-guide)
- [Testing Strategy](#-testing-strategy)
- [Customization](#️-customization)
- [Not Verified Yet](#-not-verified-yet)
- [References](#-references)

## 🏗️ Architecture Overview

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

**Decision**: `crossRegionReferences: true` on both stacks. CDK writes the key ARN to SSM in Osaka and reads it with a custom resource in Tokyo.

**Trade-offs**:
- ❌ Adds a CDK-managed custom resource and SSM parameters. A deterministic alias ARN is an alternative if you prefer no custom resource.

### Well-Architected Framework Alignment

- **Reliability**: point-in-time recovery in a second Region; the monitoring itself fails loudly.
- **Security**: CMKs in both Regions, isolated subnets, IAM database authentication on, least-privilege check role.
- **Operational Excellence**: replication health is a metric with alarms, not something checked by hand.

## 🔒 Security Considerations

- The check role can describe only the source instance and the replicated backups in the DR Region, and can publish metrics only to its own namespace (`cloudwatch:namespace` condition).
- The alarm topic is KMS-encrypted and denies non-TLS publishing; the key policy allows CloudWatch from this account only.
- cdk-nag (AwsSolutions) runs in `test/compliance/`. Suppressions are limited to the sample database (single-AZ, no deletion protection, default port, no secret rotation) and the CDK cross-Region reference reader, each with a reason.

## 🚀 Deployment Guide

```bash
cd infrastructure
npm install
export PROJECT=rds-replication-demo
export ENV=dev
npm run bootstrap -w workspaces/rds-automated-backup-replication   # both Regions, first time only
npm run deploy:all -w workspaces/rds-automated-backup-replication
```

Edit `parameters/dev-params.ts` for the DR Region, retention and alarm thresholds. The sample thresholds are placeholders: set them from the RPO of your workload.

## 🧪 Testing Strategy

```bash
npm test -w workspaces/rds-automated-backup-replication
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

## ⚠️ Not Verified Yet

- Not deployed: the replication start time, the actual lag values, and the restore in Osaka are untested.
- No cost estimate (replicated storage and cross-Region transfer).
- No `overview.drawio.svg` diagram and no `pages/patterns.json` entry yet.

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
