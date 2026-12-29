# DynamoDB Basics — Single-Table Design with TableV2

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 100](https://img.shields.io/badge/Level-100-green?style=flat-square)
![Services](https://img.shields.io/badge/Services-DynamoDB%20%7C%20Lambda%20%7C%20KMS-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

## Introduction

In this pattern you learn:

- How to design partition and sort keys from **access patterns** (customers and their orders in one table)
- What a **global secondary index (GSI)** is and why its projection matters
- How **TTL** deletes old items for free, and why expired items can still be read for a while
- **Point-in-time recovery (PITR)** and **deletion protection**, and why they differ per environment
- The three **encryption** choices (AWS owned, AWS managed, customer managed key)
- **On-demand vs provisioned** capacity
- Granting a Lambda function access with `grantReadWriteData()` vs a **fine-grained** policy

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
aws lambda invoke ──> Lambda (Python, inline)  ──PutItem / Query──>  DynamoDB table  <name>-orders (TableV2)
                       example-<env>-orders-api                         PK / SK      (base table)
                       role: PutItem on table,                          GSI1PK / GSI1SK (GSI1, INCLUDE projection)
                             Query on table + GSI1                       TTL: expiresAt
                                                                         PITR, deletion protection, encryption
                                                                         (per-environment parameters)
```

### Item layout (single-table design)

| Item | PK | SK | GSI1PK | GSI1SK | Other attributes |
| --- | --- | --- | --- | --- | --- |
| Order | `CUSTOMER#C001` | `ORDER#2026-12-27T09:00:00Z#a1b2c3` | `STATUS#PENDING` | `2026-12-27T09:00:00Z#a1b2c3` | customerId, orderId, status, total, createdAt, expiresAt |
| (future) Customer profile | `CUSTOMER#C001` | `PROFILE` | – | – | name, email… |

| Access pattern | Request |
| --- | --- |
| Orders of one customer, newest first | `Query` on the table: `PK = CUSTOMER#C001 AND begins_with(SK, "ORDER#")`, `ScanIndexForward=false` |
| Orders in one status, newest first | `Query` on GSI1: `GSI1PK = STATUS#PENDING`, `ScanIndexForward=false` |

### Main components

| Component | Role |
| --- | --- |
| `OrdersTableConstruct` | `dynamodb.TableV2` with PK/SK, GSI1, TTL, PITR, deletion protection, encryption and optional Contributor Insights |
| `OrdersFunctionConstruct` | Python 3.15 function (code in `lambda/orders/index.py`, embedded inline), its log group and a least-privilege role |
| `parameters/dev-params.ts` / `prd-params.ts` | Development and production values for the same stack |

## 🎯 Design Decisions

### 1. Keys come from access patterns, not from the entity

In a relational database you design tables first and write queries later. In DynamoDB you list the queries first: `Query` can only read **one partition key value**, sorted by the sort key. So the customer ID is the partition key and the sort key starts with `ORDER#<createdAt>`, which gives "orders of a customer, newest first" in one request. The generic names `PK` / `SK` let other entities (a customer profile, addresses) live under the same customer later without changing the table — this is the single-table design.

Avoid `Scan` for application queries: it reads (and bills) the whole table.

### 2. A GSI for the second access pattern, with an INCLUDE projection

"Orders in status PENDING" cannot be served by the base table, because the status is not in the key. GSI1 re-keys the same items by `GSI1PK = STATUS#<status>`. Only items that have `GSI1PK` appear in the index (a *sparse index*), so non-order items never cost index writes.

The projection decides which attributes are copied into the index. `ALL` is simplest but doubles storage and write cost for every attribute; `KEYS_ONLY` forces a second read. This pattern uses `INCLUDE` with only what the "orders by status" list shows (`customerId`, `orderId`, `total`, `expiresAt`). GSIs are eventually consistent: a just-written order may appear in GSI1 a moment later.

> A low-cardinality GSI partition key such as a status concentrates writes on a few partitions. That is fine for a sample; at scale add a shard suffix (`STATUS#PENDING#3`) or key by date.

### 3. TTL is free deletion, but not immediate

The function writes `expiresAt` (epoch **seconds**) on each order. DynamoDB deletes expired items in the background at no write cost, typically within a few days, not at the exact second. Until then a `Query` still returns them, so the function filters with `expiresAt > now`. (A filter is applied after the read: filtered items still consume read capacity.)

### 4. PITR and deletion protection differ per environment

| Parameter | dev | prd (example) |
| --- | --- | --- |
| `pointInTimeRecovery` / `recoveryPeriodInDays` | on / 7 days | on / 35 days |
| `deletionProtection` | `false` | `true` |
| `retainOnDelete` (DeletionPolicy) | `false` (Delete) | `true` (Retain) |
| `encryption` | `awsOwned` | `customerManaged` |
| `contributorInsights` | on (to try it) | on |

- **PITR** keeps continuous backups and restores to any second in the window, into a *new* table. It protects against bad writes and deletes by the application.
- **Deletion protection** is a table setting: nobody (console, CLI, CloudFormation) can delete the table until it is turned off. `RemovalPolicy.RETAIN` is a different layer: CloudFormation leaves the table behind when the stack is deleted. Production uses both.
- Stack **termination protection** (in `bin/`) is a third, separate switch on the stack.

### 5. Encryption: the key, not whether to encrypt

Every DynamoDB table is encrypted at rest. The choice is whose key:

| Mode | Cost | Visibility / control | Synthesized `SSESpecification` |
| --- | --- | --- | --- |
| `awsOwned` (default) | free | key owned by DynamoDB; no CloudTrail entries for key use | `SSEEnabled: false` (yes, this still means encrypted) |
| `awsManaged` | KMS request charges | `aws/dynamodb` key in your account; key use in CloudTrail | `SSEEnabled: true, SSEType: KMS` |
| `customerManaged` | KMS key (~1 USD/month) + requests | your key policy, rotation, can disable the key to cut off access | `SSEEnabled: true, SSEType: KMS` + replica `KMSMasterKeyId` |

Choose a customer managed key when a policy requires control over the key (separate administrators, revoking access, audit of key use).

### 6. On-demand by default, with a request-unit cap

On-demand bills per request and needs no capacity planning, which suits new, small or spiky workloads. `maxReadRequestUnits` / `maxWriteRequestUnits` cap throughput so a bug or a load test cannot run up the bill (requests above the cap are throttled). The caps here apply to the table, not to `GSI1`. Provisioned capacity (`billing.mode: 'provisioned'`, fixed reads and auto-scaled writes in this sample) is cheaper for steady, predictable traffic.

### 7. `grantReadWriteData()` vs a fine-grained policy

`grantReadWriteData()` is one line, but grants every data-plane action (`GetItem`, `Scan`, `DeleteItem`, `BatchWriteItem`…) on the table **and `index/*`**. The default `grantMode: 'fineGrained'` grants only what the code calls: `PutItem` on the table, `Query` on the table and on `index/GSI1`. Switch `grantMode` to compare the two policies in `cdk synth`.

With a customer managed key, a hand-written DynamoDB statement is not enough: the function also needs the KMS key. `grantReadWriteData()` adds that automatically; the fine-grained mode adds the same KMS actions limited by `kms:ViaService = dynamodb.<region>.amazonaws.com`, so the key can be used only through DynamoDB.

### 8. TableV2 renders `AWS::DynamoDB::GlobalTable`

`TableV2` always synthesizes `AWS::DynamoDB::GlobalTable`, even with one region. Per-replica settings — PITR, deletion protection, Contributor Insights, read caps, the KMS key ARN — appear under `Replicas[0]`, not at the top level. Keep this in mind when reading the template or writing tests. Adding a region later is `replicas: [{ region: '...' }]` without replacing the table (moving from the older `Table` construct to `TableV2` needs a migration).

## ⚙️ Parameters (`parameters/*.ts` → `dynamodb`)

| Key | Description |
| --- | --- |
| `billing` | `{ mode: 'onDemand', maxReadRequestUnits?, maxWriteRequestUnits? }` or `{ mode: 'provisioned', readCapacity, minWriteCapacity, maxWriteCapacity, targetWriteUtilizationPercent }` |
| `encryption` | `awsOwned` / `awsManaged` / `customerManaged` |
| `pointInTimeRecovery`, `recoveryPeriodInDays` | PITR on/off and window (1–35 days) |
| `deletionProtection` | DynamoDB deletion protection |
| `retainOnDelete` | Keep the table (and key) when the stack is deleted |
| `contributorInsights` | CloudWatch Contributor Insights on the table and GSI1 |
| `ttlAttributeName`, `orderTtlDays` | TTL attribute and how long the sample keeps orders |
| `grantMode` | `fineGrained` / `readWriteData` |
| `logRetentionDays` | Function log retention |

## 🚀 Deploy and try it

```bash
cd infrastructure
npm ci
cd workspaces/dynamodb-basics
export PROJECT=example ENV=dev
npm run synth
npm run stage:deploy:all

# Write two orders and read them back
FN=example-dev-orders-api
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"putOrder","customerId":"C001","status":"PENDING","total":1200}' /dev/stdout --profile $PROJECT-$ENV
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"putOrder","customerId":"C001","status":"SHIPPED","total":800}' /dev/stdout --profile $PROJECT-$ENV
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"listCustomerOrders","customerId":"C001"}' /dev/stdout --profile $PROJECT-$ENV
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"listOrdersByStatus","status":"PENDING"}' /dev/stdout --profile $PROJECT-$ENV

aws dynamodb describe-continuous-backups --table-name example-dev-orders --profile $PROJECT-$ENV
```

## 📊 Observed results

| Test | Result |
| --- | --- |
| `putOrder` ×2, `listCustomerOrders` | Both orders returned, newest first |
| `listOrdersByStatus` (`PENDING`) | Only the pending order, with the projected attributes only (no `status`, `createdAt`, `entityType`) |
| Expired item still in the table | A raw `Query` returned 3 items, `listCustomerOrders` returned only the 2 live ones |
| Table settings | PITR `ENABLED` with 7 days, TTL on `expiresAt`, Contributor Insights `ENABLED`, on-demand caps 100 / 100 |
| Function role (IAM policy simulation) | `PutItem` and `Query` allowed; `Scan` and `DeleteItem` denied |

- **The on-demand caps cover the table only.** `describe-table` shows no cap on `GSI1`. Set one on the index as well if queries against it can run up the bill.
- **Not tested**: deletion by TTL itself, a point-in-time restore, throttling at the cap, and the provisioned mode.

## 🧪 Tests

```bash
npm test                 # unit + snapshot + cdk-nag
npm run test:unit
npm run test:snapshot:update
```

The cdk-nag test checks four variants (default, customer managed key, `grantReadWriteData`, both). The only suppressions are the `index/*` wildcard that `grantReadWriteData()` produces, and `kms:GenerateDataKey*` / `kms:ReEncrypt*` on the single table key.

## 💰 Cost (rough estimate, ap-northeast-1)

An estimate only; check the [DynamoDB pricing](https://aws.amazon.com/dynamodb/pricing/) page.

| Item | Trying the sample | Note |
| --- | --- | --- |
| On-demand requests | well under 1 USD | billed per million read/write request units |
| Storage | ~0 USD | billed per GB-month; a few items are a few KB |
| PITR | ~0 USD | billed per GB-month of table size |
| Contributor Insights | a few cents | billed per million events; turn it off when not needed |
| Customer managed KMS key (prd) | ~1 USD/month | plus requests |
| Lambda / CloudWatch Logs | ~0 USD | within the free tier for a few invocations |

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

With the dev parameters the table and log group are deleted with the stack. With `deletionProtection: true` the stack deletion fails until you turn deletion protection off; with `retainOnDelete: true` the table (and its KMS key) stay and must be deleted by hand.

## 📚 References

- [Best practices for designing and architecting with DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/best-practices.html)
- [Using Global Secondary Indexes in DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/GSI.html)
- [Using time to live (TTL) in DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html)
- [Point-in-time recovery for DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/PointInTimeRecovery.html)
- [DynamoDB encryption at rest](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/EncryptionAtRest.html)
- [DynamoDB throughput capacity (on-demand and provisioned)](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/capacity-mode.html)
- [aws-cdk-lib.aws_dynamodb.TableV2](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_dynamodb.TableV2.html)
