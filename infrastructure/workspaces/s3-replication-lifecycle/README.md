# S3 Replication + Lifecycle — Cross-Region Copy with RTC, SSE-KMS and Storage-Class Tiering

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-S3%20%7C%20KMS%20%7C%20CloudWatch-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

A versioned S3 bucket in Tokyo (ap-northeast-1) replicates every object to a bucket in Osaka (ap-northeast-3) with **S3 Replication Time Control (RTC)**, **replication metrics** and **delete marker replication**. Both buckets use **SSE-KMS** with their own customer managed key, each bucket has **lifecycle rules** that move data to cheaper storage classes and clean up old versions, and two **CloudWatch alarms** watch the replication.

In this pattern you learn:

- How to configure cross-region replication (CRR) with the native `replicationRules` of the CDK `Bucket`, without CloudFormation overrides
- How to replicate SSE-KMS objects into a bucket encrypted with a different key in another region
- How to connect two stacks in different regions **without** cross-region references
- Which lifecycle rules a versioned bucket needs, and what a transition really costs (minimum storage duration, minimum object size, request charges)
- How to alarm on `ReplicationLatency` and `OperationsFailedReplication`

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
ap-northeast-1 (Source stack)                               ap-northeast-3 (Destination stack, deployed first)
┌───────────────────────────────────────────┐               ┌───────────────────────────────────────────┐
│ S3 source bucket (versioned, SSE-KMS)      │  CRR + RTC    │ S3 destination bucket (versioned, SSE-KMS)│
│   key: alias/<prj>-<env>-s3-source         │ ────────────> │   key: alias/<prj>-<env>-s3-replica       │
│   lifecycle:                               │  delete       │   lifecycle:                              │
│     current    -> Intelligent-Tiering 30d  │  markers too  │     current    -> Glacier IR 30d          │
│     noncurrent -> Glacier IR 30d,          │               │     noncurrent -> expire 120d             │
│                   expire 120d (keep 3)     │               │     abort MPU 7d, expired delete markers  │
│     abort MPU 7d, expired delete markers   │               │   Object Lock (optional, off by default)  │
│ IAM replication role (least privilege)     │               └───────────────────────────────────────────┘
│ CloudWatch alarms (AWS/S3)                 │
│   ReplicationLatency > 900 s (2 x 5 min)   │
│   OperationsFailedReplication >= 1         │──> SNS topic (KMS CMK) ──> e-mail (optional)
└───────────────────────────────────────────┘

Shared without exports: bucket names <prj>-<env>-s3repl-{src,dst}-<account>-<region>, key alias alias/<prj>-<env>-s3-replica
```

### Main components

| Component | Role |
| --- | --- |
| `ReplicationDestinationStack` (ap-northeast-3) | Replica KMS key with a fixed alias, destination bucket with its own lifecycle and optional Object Lock |
| `ReplicationSourceStack` (ap-northeast-1) | Source KMS key, source bucket with the replication rule and lifecycle, replication IAM role |
| `ReplicationAlarmsConstruct` | SNS topic (KMS CMK, TLS only) and the two replication alarms |
| `replicationNames()` (stage) | Builds the bucket names and key alias that both stacks use |

## 🎯 Design Decisions

### 1. CRR vs SRR

| | Cross-Region Replication (CRR) | Same-Region Replication (SRR) |
| --- | --- | --- |
| Purpose | Regional disaster recovery, data residency in a second region, lower latency for users in another region | Log aggregation, copies between accounts (prod → audit), separate copies with different ownership in the same region |
| Data transfer | Inter-region transfer charge per GB | No inter-region transfer charge |
| RTC | Available | Available |

This pattern is about DR, so it uses CRR from Tokyo to Osaka. The CDK code is the same for SRR: only the destination region changes. The stack refuses a destination in the same region, because the pattern's names and alarms assume two regions.

### 2. Two stacks, no cross-region reference

A stack can only reference resources in its own region. CDK offers `crossRegionReferences: true`, which writes the value to an SSM parameter in the other region through a custom resource. That adds a Lambda function, makes the destination stack hard to update (the export cannot change while it is in use) and couples the deploy order to the custom resource.

The values the source needs are only **names**, so this pattern makes them deterministic instead:

- Bucket names: `<project>-<env>-s3repl-{src|dst}-<account>-<region>`. `Aws.ACCOUNT_ID` resolves to `AWS::AccountId` in each stack, which is the same account.
- Replica key: the destination stack gives it the alias `alias/<project>-<env>-s3-replica`, and the source rule uses the **alias ARN** in the DR region as `ReplicaKmsKeyID` (S3 accepts a key ARN or an alias ARN there).

The stage adds a stack dependency so the destination is deployed first: S3 checks that the destination bucket exists and is versioned when the replication configuration is written. If you prefer an existing key, set `replicaKmsKeyArn`; the alias is then not used.

### 3. Own replication role (and why not `Alias.fromAliasName`)

`Bucket` creates a replication role and grants it permissions when you omit `replicationRole`. With a key imported by alias ARN, that grant would put the **alias ARN** in the IAM `Resource`, and IAM evaluates KMS calls against the **key ARN**, so the grant would never match. `kms.Alias.fromAliasName()` does not help across regions either: its `keyArn` is built with the region of the stack that imports it (ap-northeast-1 here), not the region of the key.

So the source stack passes its own role and writes the statements explicitly:

| Statement | Actions | Scope |
| --- | --- | --- |
| Source bucket | `s3:GetReplicationConfiguration`, `s3:ListBucket` | source bucket |
| Source versions | `s3:GetObjectVersionForReplication`, `s3:GetObjectVersionAcl`, `s3:GetObjectVersionTagging` (+ `s3:GetObjectRetention`, `s3:GetObjectLegalHold` with Object Lock) | source objects |
| Destination | `s3:ReplicateObject`, `s3:ReplicateDelete`, `s3:ReplicateTags` | destination objects |
| Decrypt | `kms:Decrypt` | source key, via S3 in ap-northeast-1, encryption context = source bucket |
| Encrypt replicas | `kms:Encrypt`, `kms:GenerateDataKey` | `key/*` in ap-northeast-3 **with** `kms:ResourceAliases = alias/<prj>-<env>-s3-replica`, via S3 in ap-northeast-3, encryption context = destination bucket |

The encryption-context conditions allow both the bucket ARN and `bucket/*`, because with S3 Bucket Keys the context is the bucket ARN and without them the object ARN.

### 4. Replication rule settings

- **`sseKmsEncryptedObjects: true`**: without it, S3 skips every SSE-KMS object, which here is every object.
- **RTC** (`enableReplicationTimeControl`): S3 replicates 99.99% of objects within 15 minutes and publishes the replication metrics with a 15-minute event threshold. CDK refuses RTC without `metrics`, so the rule always enables metrics; with RTC off the metrics stay on without an event threshold.
- **Delete marker replication**: a simple `DELETE` in the source hides the object in the replica too, so readers in the DR region see the same state. Deletes **of a specific version** are never replicated, which is what protects the replica against a malicious or mistaken permanent delete. Delete markers created by a lifecycle expiration are not replicated either. CDK rejects delete marker replication together with a tag filter, which is why the rule has no tag filter.
- **Existing objects are not replicated.** Objects uploaded before the rule exists need S3 Batch Replication.

### 5. Lifecycle rules and what a transition costs

Lifecycle actions are **not** replicated, so each bucket has its own rules.

| Bucket | Rule | Why |
| --- | --- | --- |
| Source | current → Intelligent-Tiering after 30 days | Access patterns unknown: Intelligent-Tiering moves objects between tiers without retrieval fees and has no minimum storage duration |
| Source | noncurrent → Glacier Instant Retrieval after 30 days, delete after 120 days, keep the 3 newest | Old versions are rarely read but must be restorable in milliseconds |
| Both | abort incomplete multipart uploads after 7 days | Parts of failed uploads are billed but invisible in the object list |
| Both | remove expired object delete markers | After all versions behind a delete marker expire, the marker remains and slows `LIST` |
| Destination | current → Glacier Instant Retrieval after 30 days, noncurrent deleted after 120 days | The replica is read only in a DR event |

`ExpiredObjectDeleteMarker` cannot be combined with a current-version expiration in one rule, so each cleanup has its own rule.

Cost points to check before changing the numbers:

- **Minimum storage duration**: Glacier Instant Retrieval bills at least 90 days, Standard-IA 30 days, Glacier Flexible Retrieval 90 days, Deep Archive 180 days. Deleting or overwriting earlier still charges the remainder. Here noncurrent versions spend at least 90 days in Glacier IR (30 → 120 days) and are not charged twice.
- **Minimum object size**: Standard-IA and Glacier IR bill at least 128 KB per object; by default lifecycle does not transition objects smaller than 128 KB. Intelligent-Tiering does not monitor or tier objects under 128 KB.
- **Transition requests are charged per 1,000 objects.** For millions of small objects the transition can cost more than it saves.
- **Intelligent-Tiering** adds a small monitoring fee per 1,000 objects.

### 6. Object Lock (optional, off by default)

`replicaObjectLock` turns on Object Lock with a default retention on the **destination** bucket, so the DR copy cannot be deleted before the retention ends (`GOVERNANCE` can be bypassed with `s3:BypassGovernanceRetention`; `COMPLIANCE` cannot be bypassed by anyone). The replication role then also gets `s3:GetObjectRetention` and `s3:GetObjectLegalHold`. The noncurrent-version expiration cannot delete a locked version before its retention ends, and the destination bucket is retained on destroy (no auto-delete), because the locked objects could not be removed anyway.

### 7. Alarms

The replication metrics are published in the **source** region in the `AWS/S3` namespace with the dimensions `SourceBucket`, `DestinationBucket` and `RuleId`, so the alarms live in the source stack.

| Alarm | Metric | Default |
| --- | --- | --- |
| `<prj>-<env>-s3-replication-latency` | `ReplicationLatency` (Maximum, 5 min) | > 900 s for 2 periods (the RTC target) |
| `<prj>-<env>-s3-replication-failed-operations` | `OperationsFailedReplication` (Sum, 5 min) | >= 1 |

Missing data is treated as not breaching, because the metrics are emitted only while there is something to replicate. Failed operations usually point to the role, the replica key or the destination bucket policy.

## ⚙️ Parameters

`parameters/dev-params.ts` → `s3ReplicationLifecycle`:

| Parameter | Default | Description |
| --- | --- | --- |
| `destinationRegion` | `ap-northeast-3` | DR region (must differ from the source region) |
| `enableReplicationTimeControl` | `true` | S3 RTC (extra per-GB charge) |
| `replicateDeleteMarkers` | `true` | Delete marker replication |
| `replicaKmsKeyArn` | unset | Use an existing key in the DR region instead of the alias |
| `sourceLifecycle.*` | 30 / 30 / 120 / 3 / 7 | Intelligent-Tiering days, noncurrent Glacier IR days, noncurrent expiration days, noncurrent versions kept, MPU abort days |
| `destinationLifecycle.*` | 30 / 120 / 7 | Glacier IR days, noncurrent expiration days, MPU abort days |
| `replicaObjectLock` | unset (off) | `{ mode: 'GOVERNANCE' \| 'COMPLIANCE', retentionDays }` |
| `alarms.*` | 900 / 2 / 1 | Latency threshold (s), latency periods, failed operations threshold |
| `notificationEmail` | unset | E-mail subscribed to the alarm topic |

`bin/s3-replication-lifecycle.ts` sets `isAutoDeleteObject = true` (sample: both buckets and all versions are deleted on destroy). Set it to `false` for real data.

## 🚀 Deploy and test

```bash
cd infrastructure/workspaces/s3-replication-lifecycle
export PROJECT=example ENV=dev
# bootstrap both regions once
npx cdk bootstrap aws://<account>/ap-northeast-1 aws://<account>/ap-northeast-3 --profile ${PROJECT}-${ENV}
npm run stage:deploy:all   # deploys the Osaka stack first, then Tokyo

# put an object and check the replication status
SRC=example-dev-s3repl-src-<account>-ap-northeast-1
DST=example-dev-s3repl-dst-<account>-ap-northeast-3
echo hello > hello.txt
aws s3 cp hello.txt s3://$SRC/hello.txt --profile ${PROJECT}-${ENV}
aws s3api head-object --bucket $SRC --key hello.txt --query ReplicationStatus --profile ${PROJECT}-${ENV}   # PENDING -> COMPLETED
aws s3api head-object --bucket $DST --key hello.txt --region ap-northeast-3 \
  --query '{status:ReplicationStatus,sse:ServerSideEncryption,key:SSEKMSKeyId}' --profile ${PROJECT}-${ENV}  # REPLICA, aws:kms, replica key

# delete marker replication
aws s3 rm s3://$SRC/hello.txt --profile ${PROJECT}-${ENV}
aws s3api list-object-versions --bucket $DST --prefix hello.txt --region ap-northeast-3 --profile ${PROJECT}-${ENV}
```

Tests that run without an account:

```bash
npm test                 # unit + snapshot + cdk-nag
npx cdk synth '**' -c project=example -c env=dev
```

## 📊 Observed results

| Test | Result |
| --- | --- |
| Replication of a small object | `COMPLETED` after 23 s |
| Replica | `REPLICA`, `aws:kms` with the Osaka key, S3 Bucket Key enabled |
| `DELETE` in the source | The delete marker reached the replica after 24 s; the object version stayed |
| Permanent delete of a version in the source | The version was still in the replica 40 s later |
| Destroy | Both buckets were emptied and deleted, in both Regions |

- **S3 requires `Priority` even for a single rule.** CDK leaves it out when there is only one rule, and the bucket then fails with `Priority must be specified for this version of Cross Region Replication configuration schema`. The rule sets `priority: 1`.
- **Not tested**: lifecycle transitions, Object Lock, the two alarms firing, and replication of large or many objects.

## 💰 Cost estimate (rough, monthly, ap-northeast-1 / ap-northeast-3)

This is an estimate; check the S3, KMS and CloudWatch pricing pages for current prices.

| Item | Estimate |
| --- | --- |
| KMS customer managed keys (source, replica, alarm topic) | about USD 3 (USD 1 per key) + requests (small with S3 Bucket Keys) |
| CloudWatch alarms (2 standard) | about USD 0.20 |
| Replication metrics | billed like CloudWatch custom metrics |
| S3 RTC | per GB replicated (about USD 0.015/GB) |
| Inter-region data transfer Tokyo → Osaka | per GB replicated |
| Storage | twice the data (source + replica), reduced by the lifecycle transitions |

With a few GB of test data the total is a few USD per month, mostly the KMS keys.

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

With `isAutoDeleteObject = true` both buckets are emptied (all versions) and deleted. With Object Lock on, the destination bucket is retained: delete it after the retention of every object has ended. The KMS keys are scheduled for deletion (7-30 days pending window).

## 📚 References

- [Replicating objects within and across Regions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication.html)
- [Meeting compliance requirements with S3 Replication Time Control](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication-time-control.html)
- [Replicating encrypted objects (SSE-S3, SSE-KMS, DSSE-KMS, SSE-C)](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication-config-for-kms-objects.html)
- [Replicating delete markers between buckets](https://docs.aws.amazon.com/AmazonS3/latest/userguide/delete-marker-replication.html)
- [Monitoring progress with replication metrics](https://docs.aws.amazon.com/AmazonS3/latest/userguide/repl-metrics.html)
- [Managing the lifecycle of objects](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html)
- [Transitioning objects using Amazon S3 Lifecycle](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-transition-general-considerations.html)
- [Locking objects with Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html)
