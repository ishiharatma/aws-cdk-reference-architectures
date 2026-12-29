# Aurora Serverless v2 Basics — Scale to Zero, the Data API and Capacity Alarms

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-Aurora%20%7C%20RDS%20Data%20API%20%7C%20Lambda%20%7C%20CloudWatch-purple?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

## Introduction

This pattern is the smallest useful Aurora PostgreSQL Serverless v2 setup and shows:

- What an ACU is and how `serverlessV2MinCapacity` / `serverlessV2MaxCapacity` bound both performance and cost
- **Scale to zero** (minimum 0 ACU, auto-pause) and what it costs you: the first request after a pause waits for the resume
- The **RDS Data API**: a Lambda function **outside the VPC** runs SQL over HTTPS with IAM and the Secrets Manager secret, with no driver, no security group rule and no connection pool
- Alarms on the two Serverless v2 capacity metrics, `ACUUtilization` and `ServerlessDatabaseCapacity`
- Per-environment deletion protection, backup retention and an optional reader

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
                         ┌──────────────────────────── AWS account (ap-northeast-1) ─────────────────────────────┐
                         │                                                                                        │
 aws lambda invoke ──▶   │  Lambda (Python, outside the VPC)                                                      │
                         │    │  rds-data:ExecuteStatement (HTTPS, IAM)                                           │
                         │    ▼                                                                                   │
                         │  RDS Data API ──▶ Secrets Manager (master secret, generated)                          │
                         │    │                                                                                   │
                         │  ┌─┼──────────────────── VPC (isolated subnets only, no NAT) ────────────────────┐     │
                         │  │ ▼                                                                             │     │
                         │  │  Aurora PostgreSQL 16.13 cluster (storage encrypted, IAM auth, Data API on)   │     │
                         │  │   ├─ Writer  db.serverless  0 – 2 ACU, pauses after 10 idle minutes            │     │
                         │  │   └─ Reader  db.serverless  tier 1, scales with the writer   (optional)       │     │
                         │  │  VPC flow log (REJECT) ──▶ CloudWatch Logs                                    │     │
                         │  └───────────────────────────────────────────────────────────────────────────────┘     │
                         │                                                                                        │
                         │  CloudWatch alarms: ACUUtilization > 80 %, ServerlessDatabaseCapacity >= max            │
                         │    └──▶ SNS topic (KMS customer managed key) ──▶ e-mail (optional)                     │
                         └────────────────────────────────────────────────────────────────────────────────────────┘
```

### Main components

| Component | Resource | Notes |
| --- | --- | --- |
| Network | `ec2.Vpc` with `PRIVATE_ISOLATED` subnets in 2 AZs | No NAT gateway, no internet gateway; flow log for rejected traffic |
| Database | `rds.DatabaseCluster` with `ClusterInstance.serverlessV2('Writer')` | Aurora PostgreSQL 16.13, encrypted storage, IAM database authentication, Data API (`enableDataApi`) |
| Reader (optional) | `ClusterInstance.serverlessV2('Reader', { scaleWithWriter: true })` | Promotion tier 1, the failover target |
| Credentials | `rds.Credentials.fromGeneratedSecret('dbadmin')` | The password is generated into Secrets Manager and never appears in the template |
| Sample client | `lambda.Function` (inline Python 3.14) | Runs one read-only statement through the Data API and retries while the cluster resumes |
| Monitoring | 2 `cloudwatch.Alarm`s → SNS | ACU utilization and capacity at the ceiling |

## 🎯 Design Decisions

### 1. An ACU is the unit of both size and price

One ACU (Aurora capacity unit) is about 2 GiB of memory with matching CPU and networking. A Serverless v2 instance moves between the minimum and maximum capacity in 0.5 ACU steps, and you pay per ACU-hour for what it uses. So the two parameters mean:

- `maxCapacity` is the **performance and cost ceiling** of each instance. aws-cdk-lib refuses values above 256 and values that are not a multiple of 0.5 at synth time (tested in `parameter validation by aws-cdk-lib`).
- `minCapacity` is the **floor you always pay for** while the instance is running, and also what is warm in memory (buffer cache) when traffic arrives.

### 2. Scale to zero is a trade-off, not a free lunch

With `minCapacity: 0` the instance pauses after `autoPauseMinutes` without user connections, and while it is paused you pay for storage only, not for ACUs. The price is the **resume latency**: the first connection or Data API call after a pause starts the resume and has to wait for it (AWS documents about 15 seconds, longer after a pause of more than 24 hours). Things to know before using it:

- Anything that keeps a connection open (an application connection pool, a proxy, a monitoring agent) keeps the instance from pausing. Scale to zero fits dev / test clusters, demos, and batch-like workloads with long idle periods.
- Clients must tolerate the wait. Through the Data API a paused cluster answers `DatabaseResumingException`; the sample function retries with a back-off for up to 60 seconds, and its timeout is 90 seconds for that reason.
- Auto-pause needs Aurora PostgreSQL 16.3+, 15.7+, 14.12+ or 13.15+. aws-cdk-lib checks this at synth time: with 15.4 the cluster throws `serverlessV2 auto-pause feature is not supported by aurora-postgresql 15.4` (unit test).
- For production with users waiting on the first request, use `minCapacity: 0.5` or more. Then no `SecondsUntilAutoPause` is rendered (unit test `min capacity 0.5 renders no auto-pause setting`).

### 3. Data API instead of a direct connection for the sample client

| | RDS Data API | Direct PostgreSQL connection |
| --- | --- | --- |
| Where the client runs | Anywhere with IAM credentials; the Lambda here has **no VPC configuration** | In the VPC (or connected to it), with a security group rule to 5432 |
| Authentication | IAM policy on the cluster ARN + read access to the secret | Password from the secret, or IAM database authentication tokens |
| Connections | Managed by the service; no pool in the client | The client owns the pool (or RDS Proxy) |
| Fits | Short statements from Lambda, scripts, tools | High request rates, low latency, large result sets, PostgreSQL protocol features (`COPY`, `LISTEN`, cursors) |

The Data API keeps the network simple (isolated subnets, nothing inbound) and the permissions in IAM: `cluster.grantDataApiAccess(fn)` grants the `rds-data:*` statement actions on this cluster ARN and `GetSecretValue` / `DescribeSecret` on the master secret, nothing else. The Data API has request and response size limits; check the documentation before moving bulk reads onto it.

### 4. Generated secret, rotation left out on purpose

The master password is generated by Secrets Manager (`Credentials.fromGeneratedSecret`), attached to the cluster, and used by the Data API. Rotation needs a rotation function with network access to both the database and Secrets Manager; that is the subject of the [secrets-rotation-aurora](../secrets-rotation-aurora/) pattern, so CDK Nag's `AwsSolutions-SMG4` is suppressed here with that reason. RDS-managed master passwords (`manageMasterUserPassword`) are an alternative; check that your clients work with the RDS-managed secret before switching.

### 5. Alarms on the Serverless v2 metrics

- `ACUUtilization` is the capacity in use as a percentage of the maximum capacity. Above 80 % for 3 × 5 minutes means the max ACU is too low for the workload (or a query needs tuning).
- `ServerlessDatabaseCapacity` (Maximum) at `maxCapacity` for 15 minutes means the instance cannot grow any further.
- Both treat missing data as not breaching: a paused cluster is the expected state, not a failure.
- The topic is encrypted with a customer managed key whose policy lets CloudWatch use it (CloudWatch alarms cannot publish to a topic encrypted with the AWS managed SNS key), and the topic policy that `enforceSSL` creates gets an explicit statement for `cloudwatch.amazonaws.com`.

### 6. Production differs by parameters, not by code

| Parameter | dev (default) | Production suggestion |
| --- | --- | --- |
| `minCapacity` | 0 (scale to zero) | 0.5 or more |
| `withReader` | false | true (a tier-1 reader in another AZ is the failover target) |
| `deletionProtection` | false (deleted with the stack) | true (+ `RemovalPolicy.SNAPSHOT`: a final snapshot on stack deletion) |
| `backupRetentionDays` | 1 | 7 to 35 |

The CDK Nag test runs both variants; `AwsSolutions-RDS10` (deletion protection) is suppressed only for the dev variant.

## ⚙️ Parameters

`parameters/dev-params.ts` → `aurora`:

| Name | Default | Description |
| --- | --- | --- |
| `vpcCidr` | `10.30.0.0/16` | VPC CIDR |
| `maxAzs` | 2 | AZs (Aurora needs subnets in at least 2) |
| `databaseName` | `appdb` | Database created in the cluster |
| `minCapacity` | 0 | Minimum ACU (0 = auto-pause) |
| `maxCapacity` | 2 | Maximum ACU per instance |
| `autoPauseMinutes` | 10 | Idle minutes before pausing (5 – 1440), used only when `minCapacity` is 0 |
| `withReader` | false | Add a Serverless v2 reader in promotion tier 1 |
| `backupRetentionDays` | 1 | Automated backup retention |
| `deletionProtection` | false | Deletion protection and snapshot on stack deletion |
| `acuUtilizationAlarmPercent` | 80 | Threshold of the ACU utilization alarm |
| `notificationEmail` | (unset) | E-mail subscribed to the alarm topic |

## 💰 Cost

Rough monthly estimate for ap-northeast-1 (Aurora Standard storage configuration). **This is an estimate**: check the Aurora pricing page for current prices.

| Scenario | Calculation (approx. $0.15 per ACU-hour) | USD/month |
| --- | --- | --- |
| dev, scale to zero, ~2 busy hours a day at ~1 ACU | 1 ACU × 2 h × 30 days × $0.15 | ~9 |
| Always on at the minimum 0.5 ACU (writer only) | 0.5 × 730 × $0.15 | ~55 |
| Same with a reader | 2 × the line above | ~110 |
| Storage, I/O, Data API requests | Per GB-month, per million I/O and per million requests | small for a sample |
| KMS key, 2 alarms | $1 + 2 × $0.10 | ~1.2 |

No NAT gateway and no interface endpoints are needed, so there is no fixed network cost. Backup storage up to the cluster size within the retention period is not charged extra.

## 📋 Prerequisites

- Node.js and npm, the AWS CLI, and a profile named `<project>-<env>`
- The account bootstrapped for CDK in the target Region

## 🚀 Deploy and try it

```bash
cd infrastructure
npm ci
cd workspaces/aurora-serverless-v2-basics
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

Query through the sample function (the first call after a pause waits for the resume; `attempts` and `elapsedMs` show it):

```bash
aws lambda invoke --function-name ${PROJECT}-${ENV}-aurora-sv2-query \
  --profile ${PROJECT}-${ENV} /dev/stdout
```

Or call the Data API directly with the stack outputs:

```bash
aws rds-data execute-statement --profile ${PROJECT}-${ENV} \
  --resource-arn <ClusterArn> --secret-arn <SecretArn> \
  --database appdb --sql "select now()"
```

Watch the capacity go to 0 after 10 idle minutes:

```bash
aws cloudwatch get-metric-statistics --profile ${PROJECT}-${ENV} \
  --namespace AWS/RDS --metric-name ServerlessDatabaseCapacity \
  --dimensions Name=DBClusterIdentifier,Value=${PROJECT}-${ENV}-aurora-sv2 \
  --statistics Maximum --period 60 \
  --start-time $(date -u -d '-1 hour' +%FT%TZ) --end-time $(date -u +%FT%TZ)
```

## 📊 Observed results

| Test | Result |
| --- | --- |
| Sample function, cluster running | PostgreSQL 16.13; 1.5 s for the first call, 12–870 ms afterwards |
| Auto-pause (`autoPauseMinutes: 10`) | `ServerlessDatabaseCapacity` stayed at 1.5–2 ACU and reached 0 about 14 minutes after the last query |
| First call after the pause | Succeeded after 16 s with 3 attempts; the next call took 12 ms |
| Cluster status while paused | `available`: the status does not show the pause, only the capacity metric does |
| Alarms while paused | Both stayed `OK` |
| Deployment | About 8 minutes |

- **An idle cluster is not cheap until it pauses.** With almost no load it still used 1.5–2 ACU for those 14 minutes, so frequent short bursts cost more than the query time suggests.
- **Not tested**: the reader, `deletionProtection: true`, the alarms firing, and the longer resume after a pause of more than 24 hours.

## 🧪 Tests

```bash
npm test -w workspaces/aurora-serverless-v2-basics
```

| Test | What it checks |
| --- | --- |
| `test/unit/aurora-serverless-v2.test.ts` | Scaling configuration (0 – 2 ACU, `SecondsUntilAutoPause: 600`), encryption / Data API / IAM auth, generated secret, isolated subnets, deletion policy per environment, the optional reader, synth-time validation by aws-cdk-lib, the Lambda outside the VPC and its IAM scope, the alarms |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions with the dev parameters and with production-like parameters |
| `test/snapshot/snapshot.test.ts` | Template and resource counts |

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

With `deletionProtection: true`, turn deletion protection off first; the cluster then leaves a final snapshot, which you delete separately.

## 📚 References

- [Aurora Serverless v2](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2.html)
- [Scaling to zero ACUs with automatic pause and resume](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html)
- [Using the RDS Data API](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/data-api.html)
- [Amazon Aurora pricing](https://aws.amazon.com/rds/aurora/pricing/)
