# ElastiCache Serverless for Valkey — Usage Limits, IAM Authentication and Cache-Aside

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-ElastiCache%20Serverless%20%7C%20Valkey%20%7C%20Lambda%20%7C%20KMS%20%7C%20CloudWatch-purple?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

## Introduction

This pattern is a small, production-minded ElastiCache Serverless for Valkey setup and shows:

- **Serverless vs node-based** ElastiCache: no node type, no shards, no replicas to size; you pay for stored data (GB-hours) and requests (ECPUs)
- **Usage limits** (`CacheUsageLimits`) on data storage and ECPU per second as the cost ceiling, and alarms that fire **before** the limits are reached
- Encryption at rest with a **customer managed KMS key**; TLS in transit is always on for serverless caches
- **RBAC with IAM authentication**: there is no `default` user in the user group, the application user has no password and connects with a SigV4 token signed by its IAM role
- A security group that accepts 6379 **only from the consumer security group**, in isolated subnets with no NAT gateway
- The **cache-aside** pattern in a Lambda function in the VPC

aws-cdk-lib 2.276 has no L2 construct for ElastiCache, so the pattern uses the L1 constructs `CfnServerlessCache`, `CfnUser` and `CfnUserGroup` directly.

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
┌──────────────────────────────── AWS account (ap-northeast-1) ─────────────────────────────────┐
│                                                                                                │
│  ┌──────────────────────── VPC (isolated subnets in 2-3 AZs, no NAT) ───────────────────────┐  │
│  │                                                                                           │  │
│  │  Lambda (Python, consumer SG)                ElastiCache Serverless for Valkey (cache SG) │  │
│  │    1. sign IAM token locally (SigV4)  ──TLS 6379──▶  primary endpoint  (reader: 6380)     │  │
│  │    2. AUTH app-user <token>                     user group: app-user (iam), no default    │  │
│  │    3. GET app:<id>  → miss → SET EX 300         usage limits: data GB / ECPU per second   │  │
│  │                                                 KMS CMK at rest, daily snapshots          │  │
│  └───────────────────────────────────────────────────────────────────────────────────────────┘  │
│                                                                                                │
│  CloudWatch alarms: BytesUsedForCache / ElastiCacheProcessingUnits / ThrottledCmds             │
│        └──▶ SNS topic (KMS CMK, TLS only) ──▶ e-mail (optional)                                │
└────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### Main components

| Component | Resource | Purpose |
|---|---|---|
| VPC | `AWS::EC2::VPC` (isolated subnets only) + REJECT flow log | Private network for the cache and its consumer |
| Cache | `AWS::ElastiCache::ServerlessCache` (`engine: valkey`, major version 8) | The cache, with usage limits, CMK and snapshots |
| Users | `AWS::ElastiCache::User`, `AWS::ElastiCache::UserGroup` | IAM-authenticated application user, no `default` user |
| Key | `AWS::KMS::Key` (rotation on) | Encrypts the cache data and snapshots |
| Security groups | cache SG, consumer SG | 6379 from the consumer SG only; the consumer may only reach 6379 |
| Consumer | `AWS::Lambda::Function` (Python 3.15, in the VPC) | Cache-aside sample without a client library |
| Alarms | 3 × `AWS::CloudWatch::Alarm` + encrypted SNS topic | Storage and ECPU near the limits, throttled commands |

## 🎯 Design Decisions

### 1. Serverless or node-based?

| | Serverless | Node-based (cluster) |
|---|---|---|
| Sizing | None: scales storage and throughput automatically | Choose node type, shard count, replicas |
| High availability | Built in, data replicated across AZs | You configure replicas and Multi-AZ |
| Billing | Data stored (GB-hours) + ECPUs | Node-hours, whether used or not |
| Minimum cost | Valkey has a small minimum of stored data billed | Smallest node running 24/7 |
| Control | Few knobs (limits, snapshots, users) | Parameter groups, maintenance windows, data tiering, etc. |

Choose serverless when the load is spiky or unknown, or when nobody wants to size nodes. Choose node-based when the load is steady and high (reserved nodes become cheaper), or when you need settings that serverless does not expose.

### 2. ECPU: how requests are billed

An ElastiCache Processing Unit (ECPU) is consumed by every command, by vCPU time and by data transferred: a simple GET/SET of up to about 1 KB uses roughly 1 ECPU, larger values and heavier commands use more. Storage is billed per GB-hour of the average data stored. The `ElastiCacheProcessingUnits` metric is a count per period, so a limit of `maxEcpuPerSecond` corresponds to `maxEcpuPerSecond × 60` per 1-minute sum; the alarm threshold is computed that way.

### 3. Usage limits are the cost ceiling — alarm before them

Without limits a serverless cache keeps scaling, and so does the bill. `cacheUsageLimits.dataStorage.maximum` and `cacheUsageLimits.ecpuPerSecond.maximum` stop that, but at the limit the cache **evicts keys / rejects writes** (storage) or **throttles** requests (ECPU). The alarms fire at `storageAlarmPercent` / `ecpuAlarmPercent` of the limits (80% by default), plus `ThrottledCmds > 0`, so you raise a limit before clients notice.

### 4. IAM authentication instead of a password

The application user has `AuthenticationMode: { Type: iam }`: its password is a SigV4-presigned `connect` request (valid 15 minutes, used once at `AUTH`) signed with the credentials of the Lambda role. There is no secret to store or rotate. Requirements, all set here:

- user ID and user name are identical
- the role needs `elasticache:Connect` on **both** the serverless cache ARN and the user ARN
- the token for a serverless cache includes `ResourceType=ServerlessCache`
- IAM-authenticated connections are closed after 12 hours; long-lived clients must reconnect with a new token

A client without `AUTH` acts as the `default` user. A Valkey user group does not need that user (a Redis OSS one does), so it is left out and no command works without a named user. Adding a disabled one is not an option with CloudFormation: ElastiCache rejects `NoPasswordRequired` for a Valkey user (`No-password-required is not allowed for a user with engine Valkey`). The application user can only touch keys matching `appKeyPattern` (`~app:*`) and only read/write/connection commands (`-@all +@read +@write +@connection`).

### 5. Network: only the consumer reaches the cache

Both security groups are created with `allowAllOutbound: false`. The cache SG accepts TCP 6379 only from the consumer SG; the consumer SG may only open 6379 to the cache SG. The Lambda function needs no other route: the IAM token is signed locally with botocore, so no STS or ElastiCache API endpoint is required. Reads from the reader endpoint (port 6380, `READONLY`) are not used; add a 6380 rule pair if you use it.

### 6. A Lambda in a VPC with your own role needs the ENI permissions

With `role` passed explicitly, `lambda.Function` with `vpc` does **not** attach `AWSLambdaVPCAccessExecutionRole` (it does so only for the role it creates). The stack adds the ENI actions as an inline statement (covered by a unit test); without them the deployment fails when Lambda tries to create its network interfaces.

### 7. The sample has no client library on purpose

The Lambda Python runtime does not include a Valkey client, and inline code cannot bundle one. The handler implements just enough RESP (`AUTH`, `GET`, `SET … EX`) over a TLS socket to show the cache-aside flow. A real application should use a client such as valkey-glide or redis-py from a layer or a bundled package, keep the connection across invocations and refresh the token before it expires.

### 8. Cache-aside

1. `GET app:<id>` — on a hit, return the value
2. on a miss, load from the source of truth (simulated here), then `SET app:<id> <value> EX 300`
3. a TTL bounds both staleness and storage; invalidate (`DEL`) on writes to the source of truth when staleness matters

## ⚙️ Parameters

Set in `parameters/dev-params.ts` (`valkey`):

| Parameter | dev value | Description |
|---|---|---|
| `vpcCidr` | `10.40.0.0/16` | VPC CIDR |
| `maxAzs` | `2` | 2 or 3 AZs (validated) |
| `majorEngineVersion` | `'8'` | Valkey major version |
| `maxDataStorageGb` | `1` | Data storage limit, 1-5000 GB (validated) |
| `maxEcpuPerSecond` | `5000` | ECPU per second limit, 1000-15,000,000 (validated) |
| `snapshotRetentionDays` | `1` | 0 disables automatic snapshots, max 35 |
| `dailySnapshotTime` | `'18:00'` | UTC (03:00 JST) |
| `appUserName` | `'app-user'` | IAM-authenticated user (user ID = user name) |
| `appKeyPattern` | `'app:*'` | Keys the user may access; the prefix is passed to the Lambda |
| `storageAlarmPercent` / `ecpuAlarmPercent` | `80` / `80` | Alarm thresholds as a share of the limits |
| `retainOnDelete` | `false` | `true` keeps the cache, key and logs on stack deletion |
| `notificationEmail` | (unset) | Optional alarm e-mail |

## 💰 Cost

Rough monthly **estimate** for the dev parameters with very light traffic. Prices below are us-east-1 list prices for Valkey at the time of writing; ap-northeast-1 is somewhat higher, so check the [pricing page](https://aws.amazon.com/elasticache/pricing/) before you deploy.

| Item | Assumption | Monthly |
|---|---|---|
| Data storage | billed minimum for Valkey (100 MB) × 730 h × about $0.084/GB-hour | about $6 |
| ECPU | 1 million requests × about $0.0023 per million ECPUs | < $0.01 |
| Snapshot storage | 1 day of a tiny cache | < $0.10 |
| KMS | 2 customer managed keys | about $2 |
| Lambda, CloudWatch alarms, logs | light use | about $0.30 |
| **Total** | | **about $8-10 (expect a little more in Tokyo)** |

The usage limits cap the worst case: with `maxDataStorageGb: 1` the storage part cannot exceed about 1 GB × 730 h × the GB-hour price.

## 📋 Prerequisites

- Node.js 22+ and the repository dependencies (`npm ci` in `infrastructure/`)
- An AWS account bootstrapped for CDK, and an AWS CLI profile `${PROJECT}-${ENV}`

## 🚀 Deploy and try it

```bash
cd infrastructure/workspaces/elasticache-serverless-valkey
export PROJECT=example ENV=dev
npm run synth
npm run stage:deploy:all

# Invoke twice: the first call is a miss (SET), the second a hit (GET)
FN=$(aws cloudformation describe-stacks --stack-name ${PROJECT}-${ENV}-elasticache-serverless-valkey \
  --query "Stacks[0].Outputs[?OutputKey=='ConsumerFunctionName'].OutputValue" --output text --profile ${PROJECT}-${ENV})
aws lambda invoke --function-name "$FN" --payload '{"id":"42"}' --cli-binary-format raw-in-base64-out out.json --profile ${PROJECT}-${ENV} && cat out.json
aws lambda invoke --function-name "$FN" --payload '{"id":"42"}' --cli-binary-format raw-in-base64-out out.json --profile ${PROJECT}-${ENV} && cat out.json
```

Expected: `"hit": false` and then `"hit": true`. An `AUTH` error usually means the `elasticache:Connect` permission or the user ID / user name pair is wrong.

## 📊 Observed results

| Test | Result |
| --- | --- |
| Invoke four times with the same ID | First call `hit: false`, then `hit: true`; 141 ms for the miss including `SET`, about 10 ms for a hit (without TLS and `AUTH`) |
| Whole invocation | Billed 1,155 ms for the first call and about 275 ms for the next ones: this sample opens a new TLS connection and signs a token every time |
| Commands without `AUTH` | `NOAUTH Authentication required`, `PING` included |
| `app-user`: key outside `app:*` | `NOPERM No permissions to access a key` |
| `app-user`: `FLUSHALL` | `NOPERM`, nothing was deleted |
| Cache | Valkey 8.1, limits 1 GB and 5,000 ECPU per second, the three alarms `OK` |
| Deployment | About 6 minutes |

- **Reuse the connection.** Most of the time of a hit goes into the TLS handshake and `AUTH`, not into the cache. A real client keeps the connection across invocations.
- **Not tested**: the alarms and the behaviour at the usage limits, restoring a snapshot, and the connection limit of 12 hours for IAM users.

## 🧪 Tests

```bash
npm test                  # all
npm run test:unit         # cache, users, security groups, function, alarms
npm run test:snapshot     # template snapshot
npm run test:compliance   # CDK Nag AwsSolutions (default and production-like parameters)
```

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

With `retainOnDelete: true` the cache, the CMK and the log groups stay; delete them by hand when they are no longer needed.

## 📚 References

- [AWS::ElastiCache::ServerlessCache](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-elasticache-serverlesscache.html)
- [AWS::ElastiCache::User](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-elasticache-user.html)
- [Authenticating with IAM (ElastiCache)](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/auth-iam.html)
- [Amazon ElastiCache pricing](https://aws.amazon.com/elasticache/pricing/)
