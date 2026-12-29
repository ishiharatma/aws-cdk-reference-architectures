# EFS Shared Storage for Lambda — Access Points, TLS-Only Policy, No NAT

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#-observed-results).

Lambda gives every execution environment its own `/tmp`, and S3 is object storage, not a file system. When several functions (or a function and an ECS task or EC2 instance) need to **read and write the same files with normal file APIs**, Amazon EFS is the managed answer. This pattern shows the minimum that makes it safe: an encrypted file system, an **access point** that fixes the POSIX identity and root directory, a **file system policy** that rejects non-TLS and unauthorised mounts, and security groups that allow only NFS (TCP 2049) from the consumer.

## 🏗️ Architecture Overview

![Architecture](./overview.png)

```text
VPC (isolated subnets only: no NAT gateway, no internet gateway, flow logs for REJECT)
│
├── AZ a ── Lambda ENI ──┐                     ┌── EFS mount target (AZ a)
│                        │  TCP 2049 (TLS)     │
├── AZ c ── Lambda ENI ──┼────────────────────>┼── EFS mount target (AZ c)
│                        │                     │
│   SG: Lambda           │                     │   SG: EFS
│   egress: 2049 -> SG EFS only               │   ingress: 2049 <- SG Lambda only
│                                              │
│   Lambda (Python 3.14, arm64)                │   EFS file system
│   mounts access point at /mnt/shared         │   encrypted, elastic throughput
│   IAM: ClientMount (only via this AP),       │   Standard -> IA after 30 days, back on 1st access
│        ClientWrite                           │   automatic backups (AWS Backup)
│                                              │   policy: Deny if aws:SecureTransport=false
│                                              │           no ClientMount for anonymous clients
│                                              └── Access point: /lambda, uid/gid 1001, 750
│
└── (optional) ECS task / EC2 instance: same access point, its own SG allowed to 2049
```

### Main components

| Component | Role |
| --- | --- |
| `SharedFileSystemConstruct` | EFS file system, its security group (no rules of its own), TLS-only file system policy, access point |
| `FileConsumerFunctionConstruct` | Inline Python Lambda in the isolated subnets that mounts the access point; its own security group and log group |
| `EfsLambdaSharedStorageStack` | VPC with isolated subnets and REJECT flow logs; wires the two constructs; outputs the IDs |

The function accepts three events:

| Event | Result |
| --- | --- |
| `{"action": "write", "name": "notes.txt", "content": "hello"}` | Appends a timestamped line to `/mnt/shared/notes.txt` |
| `{"action": "read", "name": "notes.txt"}` | Returns the content (first 1 MiB) |
| `{"action": "list"}` | Lists files with size, uid and gid, and the process uid/gid |

## 🎯 Design Decisions

### 1. EFS vs S3 vs Lambda `/tmp`

| | Lambda `/tmp` | Amazon S3 | Amazon EFS |
| --- | --- | --- | --- |
| Shared between invocations | Only within one execution environment, lost when it is recycled | Yes | Yes |
| Shared between functions / ECS / EC2 | No | Yes (API) | Yes (NFS mount) |
| Access | Local file system | Object API (`GetObject` / `PutObject`), whole-object writes | POSIX file system: append, rename, locks, directories |
| Size | 512 MB to 10,240 MB per function | Practically unlimited | Elastic, grows and shrinks with data |
| Needs a VPC | No | No | Yes (mount targets are in subnets) |
| Typical use | Scratch space, caches | Data exchange, static content, data lakes, large artifacts | Shared libraries or models, files that several workers update, lift-and-shift apps that expect a file system |

Choose S3 when the data is written once and read as a whole, or when consumers are outside the VPC. Choose EFS when the code expects a file system, or when many workers update the same files. Use `/tmp` for anything that may be lost.

### 2. The access point fixes who you are and where you are

Without an access point every client sees the file system root and runs with its own uid. Lambda runs as a uid that you do not choose, so it needs an access point. The access point:

- forces every request to run as `uid/gid 1001` (`PosixUser`), so files written by Lambda, ECS and EC2 have the same owner;
- exposes `/lambda` as the client's `/` (`RootDirectory.Path`), so a consumer cannot see other directories;
- creates `/lambda` on first use with owner `1001:1001` and mode `750` (`CreationInfo`). Without `CreationInfo`, the directory must already exist, or the mount fails.

Give each application or tenant its own access point and directory rather than sharing one.

### 3. The file system policy is the second lock

Security groups decide **who can reach** a mount target. The file system policy decides **what an NFS client may do** once connected:

- `Deny * if aws:SecureTransport = false`: encryption in transit is required. Lambda always mounts with TLS; EC2 must use `mount -t efs -o tls`.
- CDK's `allowAnonymousAccess: false` adds `Allow ClientWrite, ClientRootAccess to * via mount target` but **not** `ClientMount`. A client that does not authenticate with IAM therefore cannot mount at all. The Lambda role gets `ClientMount` only with the condition `elasticfilesystem:AccessPointArn = <this access point>`, so it cannot mount the root or another access point.

Note that once a file system has a policy, clients without IAM authentication are evaluated as anonymous; with no policy at all, anyone who reaches a mount target can mount with root access.

### 4. No NAT gateway

The function only talks to the EFS mount targets inside the VPC. Lambda sends its logs through the Lambda service, not through the function's ENI, so CloudWatch Logs needs no VPC endpoint either. If your function calls other AWS APIs (for example S3 or Secrets Manager), add VPC endpoints for those services instead of a NAT gateway.

### 5. Security groups with no default rules

Both security groups are created with `allowAllOutbound: false`. `lambda.FileSystem.fromEfsAccessPoint` calls `connections.allowTo(fileSystem)`, which creates exactly one egress rule on the Lambda SG and one ingress rule on the EFS SG, both TCP 2049 between the two groups. It also makes the function depend on every mount target, so CloudFormation does not create the function before the file system is reachable.

### 6. Throughput mode

| Mode | Billing | When to use |
| --- | --- | --- |
| Elastic (default here) | Per GB read and written | Spiky or unpredictable workloads such as Lambda. No credits to run out of |
| Bursting | Included in storage; baseline grows with stored size, credits for bursts | Large, steady data sets where the stored size gives enough baseline |
| Provisioned | Fixed MiB/s per month | Known, sustained throughput above what Bursting gives. Not exposed here |

With a few GB of data, Bursting gives a very low baseline and Lambda bursts can drain the credits; Elastic avoids that and costs nothing when idle.

### 7. Lifecycle and backups

Files not accessed for 30 days move to Infrequent Access (much cheaper storage, a per-GB access charge) and move back to Standard on their first access (`AFTER_1_ACCESS`), so frequently read files do not keep paying the IA access charge. Automatic backups put the file system in the AWS Backup default plan (daily). `destroyOnRemoval: false` keeps the file system when the stack is deleted.

### 8. Optional consumers: ECS and EC2 (not deployed by this stack)

ECS Fargate task (same access point, IAM authorisation, TLS):

```ts
taskDefinition.addVolume({
  name: 'shared',
  efsVolumeConfiguration: {
    fileSystemId: fileSystem.fileSystemId,
    transitEncryption: 'ENABLED',
    authorizationConfig: { accessPointId: accessPoint.accessPointId, iam: 'ENABLED' },
  },
});
container.addMountPoints({ sourceVolume: 'shared', containerPath: '/mnt/shared', readOnly: false });
fileSystem.connections.allowDefaultPortFrom(service);
taskDefinition.taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
  actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
  resources: [fileSystem.fileSystemArn],
  conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': accessPoint.accessPointArn } },
}));
```

EC2 instance (with `amazon-efs-utils` installed, an instance profile with the same two actions, and its SG allowed to 2049):

```bash
sudo mount -t efs -o tls,iam,accesspoint=<AccessPointId> <FileSystemId>:/ /mnt/shared
```

## ⚙️ Parameters

`parameters/dev-params.ts` → `sharedStorage`:

| Parameter | Default | Description |
| --- | --- | --- |
| `network.vpcCidr` | `10.30.0.0/16` | VPC CIDR |
| `network.maxAzs` | `2` | AZs; one isolated subnet and one mount target per AZ |
| `fileSystem.transitionToIaDays` | `30` | Days without access before IA (1, 7, 14, 30, 60, 90, 180, 270, 365) |
| `fileSystem.transitionBackOnAccess` | `true` | Move back to Standard on first access |
| `fileSystem.enableAutomaticBackups` | `true` | AWS Backup default plan |
| `fileSystem.throughputMode` | `elastic` | `elastic` or `bursting` |
| `fileSystem.destroyOnRemoval` | `true` | Delete the file system with the stack (sample). Set `false` for real data |
| `accessPoint.path` | `/lambda` | Root directory of the access point (not `/`) |
| `accessPoint.uid` / `gid` | `1001` | POSIX identity of every request |
| `accessPoint.permissions` | `750` | Mode of the root directory when EFS creates it |
| `function.mountPath` | `/mnt/shared` | Must be `/mnt/<name>` (Lambda requirement) |
| `function.memorySize` / `timeoutSeconds` | `256` / `30` | Lambda settings |

## 🚀 Deploy and test manually

```bash
cd infrastructure
npm ci
cd workspaces/efs-lambda-shared-storage
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

Then invoke the function (`<project>-dev-efs-file-consumer`):

```bash
FN=<project>-dev-efs-file-consumer
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"write","name":"notes.txt","content":"hello from lambda"}' /dev/stdout
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"list"}' /dev/stdout
```

Expected: `list` shows `notes.txt` owned by `uid 1001 / gid 1001`. `processUid`/`processGid` show the user that Lambda really runs as (993/990 in our test): the access point replaces the identity on the NFS side, not in the process. Invoke `write` several times (or from a second function mounting the same access point) and `read` returns every line.

## 📊 Observed results

| Test | Result |
| --- | --- |
| Three `write` calls, then `read` and `list` | `read` returned all three lines; `notes.txt` is owned by `1001:1001`, while the process runs as `993:990` |
| 10 parallel `write` calls to one file | The calls appended without overwriting each other (first 8 lines checked) |
| File name with `../` | Rejected by the handler (`name must match …`) |
| Speed | Init 86 ms; 5–20 ms per call for these tiny files, 6 ms for the first `list` |
| File system | Encrypted, `elastic`, 2 mount targets, both lifecycle policies, backups `ENABLED` |
| Deployment | About 5 minutes |

- Deleting the stack took 22 minutes, against 5 for creating it, because CloudFormation waits for Lambda to release its network interfaces.
- **Not tested**: mounts without IAM or TLS, the ECS and EC2 consumers, the move to Infrequent Access, and the restore of a backup.

## 🧪 Tests

```bash
npm test -w workspaces/efs-lambda-shared-storage
```

| Test | What it checks |
| --- | --- |
| `test/unit/efs-lambda-shared-storage.test.ts` | Isolated subnets, encryption, throughput, lifecycle, backups, TLS-deny policy, no anonymous `ClientMount`, access point POSIX user and creation info, the single 2049 ingress/egress pair, Lambda mount config and dependency on the mount targets, IAM scoped to the access point, parameter validation |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions with the default parameters and with a retained, bursting file system |
| `test/snapshot/snapshot.test.ts` | Template and resource counts |

## 💰 Cost (estimate)

ap-northeast-1, rough monthly estimate for the sample (1 GB of data, light use). Prices change: check the [EFS pricing page](https://aws.amazon.com/efs/pricing/) before relying on the numbers.

| Item | Assumption | USD/month (approx.) |
| --- | --- | --- |
| EFS Standard storage | 1 GB | about 0.36 |
| EFS Elastic throughput | 1 GB read + 1 GB written | under 0.15 |
| AWS Backup (EFS) | 1 GB warm backup | under 0.10 |
| Lambda | a few thousand invocations | within the free tier / under 0.10 |
| VPC flow logs (REJECT only) | very little traffic | under 0.10 |
| NAT gateway / VPC endpoints | none | 0 |
| **Total** | | **under about 1** |

The cost grows mainly with stored GB (Standard is far more expensive than IA, hence the lifecycle policy) and with GB transferred in Elastic mode. There is no hourly charge for the file system, mount targets or access points.

## 🧹 Cleanup

```bash
npm run stage:destroy:all
```

With `destroyOnRemoval: true` the file system and its data are deleted. Recovery points created by automatic backups stay in the AWS Backup vault `aws/efs/automatic-backup-vault` and must be deleted there.

## 📚 References

- [Using Amazon EFS with Lambda](https://docs.aws.amazon.com/lambda/latest/dg/configuration-filesystem.html)
- [Working with Amazon EFS access points](https://docs.aws.amazon.com/efs/latest/ug/efs-access-points.html)
- [Using IAM to control file system data access](https://docs.aws.amazon.com/efs/latest/ug/iam-access-control-nfs-efs.html)
- [Amazon EFS throughput modes](https://docs.aws.amazon.com/efs/latest/ug/performance.html)
- [Managing storage lifecycle](https://docs.aws.amazon.com/efs/latest/ug/lifecycle-management-efs.html)
- [Amazon EFS volumes in Amazon ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/efs-volumes.html)
