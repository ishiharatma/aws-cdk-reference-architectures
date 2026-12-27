# GPU Batch Inference on Lambda Managed Instances - AWS CDK Reference Architecture

[![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md)
[![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

Event-driven image classification on **GPU instances of AWS Lambda Managed Instances** (GPU support announced 2026-11-18). An image uploaded to S3 goes through SQS to a container-image Event Function that runs PyTorch on a G-series instance. Lambda launches the instances, installs the GPU driver, places execution environments on them and scales them. The function code is an ordinary `handler(event, context)`.

What this pattern shows:

- How a GPU function differs from a CPU Managed Instances function: a **GPU-only capacity provider**, `AcceleratorConfig.AcceleratorMemorySize`, and container images only
- How to fill the gaps in aws-cdk-lib 2.276/2.277: no `AcceleratorConfig` property and no GPU scaling metric in the L2. Also, `MaxVCpuCount` has a minimum of 12 at the Lambda API even though the CloudFormation schema allows 2
- What was observed on a real deployment (ap-northeast-1, 2026-11-30): which instance Lambda picked, start-up and scale-to-zero timings, and how instances hide from `describe-instances`
- An isolated VPC (no NAT gateway, no internet gateway) that reaches S3, DynamoDB and CloudWatch Logs through VPC endpoints
- Batching an SQS batch into one GPU batch and reporting partial failures

## 📑 Table of Contents

- [Architecture Overview](#️-architecture-overview)
- [How GPU Functions on Lambda Managed Instances Work](#-how-gpu-functions-on-lambda-managed-instances-work)
- [Verification Results (deployed to ap-northeast-1)](#-verification-results-deployed-to-ap-northeast-1)
- [Design Decisions & Best Practices](#-design-decisions--best-practices)
- [Well-Architected Alignment](#️-well-architected-alignment)
- [Cost Optimization](#-cost-optimization)
- [Security Considerations](#-security-considerations)
- [Prerequisites](#-prerequisites)
- [Deployment Guide](#-deployment-guide)
- [Usage](#usage)
- [Testing Strategy](#-testing-strategy)
- [Customization](#️-customization)
- [Troubleshooting](#-troubleshooting)
- [Clean-up](#-clean-up)
- [References](#-references)

## 🏗️ Architecture Overview

![Architecture Overview](./overview.drawio.svg)

### Key Components

| Component | Role |
|-----------|------|
| **S3 image bucket** | Objects created under `input/` send an `ObjectCreated` notification to SQS. `input/` objects expire after 7 days. |
| **SQS queue + DLQ** | Buffers uploads. Visibility timeout is 6x the function timeout. After 5 receives a message moves to the DLQ, and a CloudWatch alarm fires. |
| **GPU capacity provider** (`AWS::Lambda::CapacityProvider`) | Allows only `g6.2xlarge`, `g5.2xlarge`, `g4dn.2xlarge` on x86_64 in three isolated subnets. `MaxVCpuCount: 12` (the Lambda minimum); the function's `maxExecutionEnvironments: 1` keeps it to one instance, which fits an 8 vCPU G-instance quota. |
| **GPU Event Function** | Container image built from `public.ecr.aws/lambda/deep-learning-containers/pytorch:cuda` (PyTorch 2.14, CUDA 13.0, Python 3.13) with ResNet-50 weights baked in. `AcceleratorMemorySize: 16`, 8 GB host memory, 4 concurrent invocations per execution environment. |
| **SQS event source mapping** | Batch size 8, 5 s batching window, `ReportBatchItemFailures`. |
| **DynamoDB result table** | One item per image: top-5 labels, GPU name, batch size, batch inference time, worker PID. TTL 7 days, PITR on. |
| **VPC endpoints** | S3 and DynamoDB gateway endpoints, CloudWatch Logs interface endpoint. No NAT gateway, no internet gateway. |
| **CloudWatch dashboard** | Capacity provider GPU metrics (`GPUUtilization`, `GPUMemoryUtilization`, `GPUAllocated`, `GPUAvailable`), queue backlog, function invocations/errors/throttles, DLQ alarm. |
| **`test-inference.sh`** | Operational check: shows the capacity provider, the function and the launched instances, uploads images, waits for results and checks the DLQ. |

### Processing flow

1. A client uploads an image to `s3://<bucket>/input/...`.
2. S3 sends an `ObjectCreated` event to SQS.
3. The event source mapping polls SQS and invokes the function with up to 8 messages.
4. The function loads all images of the batch from S3, stacks them into one tensor and runs a single forward pass on the GPU.
5. Results go to DynamoDB with `BatchWriteItem`. Messages whose image could not be read are returned in `batchItemFailures`, so only they are retried.

## 🔬 How GPU Functions on Lambda Managed Instances Work

Lambda Managed Instances (LMI) runs an Event Function on EC2 instances in your account and VPC, which Lambda manages. You decide which instance types are allowed. Lambda launches and patches the instances, places execution environments on them and scales them. GPU support adds G-series instance types and three function settings.

| | CPU function on LMI | GPU function on LMI (this pattern) |
|---|---|---|
| Instance types | C/M/R families (x86_64 or arm64) | G4dn, G5, G6, Gr6, G6e, G6f, Gr6f (x86_64 only; not `g4dn.metal`) |
| Capacity provider | Can mix CPU types | **GPU types only.** A capacity provider cannot mix GPU and non-GPU types |
| Package type | zip or container image | **Container image only** (up to 32 GB) |
| GPU selection | — | `AcceleratorConfig.AcceleratorMemorySize`: 3, 6, 12, 16, 24, 48 GB (minimum GPU memory) |
| Host memory | — | 2,048–32,768 MB |
| Concurrency per environment | Runtime dependent | Default 4, max 48. In Python each slot is a worker process with its own model copy on the GPU |
| Minimum execution environments (default) | 3 | 1 |
| Scaling signals | CPU utilization, concurrency | **GPU utilization** (default target 40%), CPU utilization, concurrency |
| GPUs per environment | — | One |

Instance selection: within `AllowedInstanceTypes`, Lambda starts with the latest generation that has the smallest GPU meeting `AcceleratorMemorySize`. In practice the smallest GPU wins over the newest generation: with `AcceleratorMemorySize: 16` and g6/g5/g4dn allowed, Lambda launched `g4dn.2xlarge` (16 GB T4), not `g6.2xlarge` (see Verification Results). When EC2 returns `InsufficientCapacityException`, it falls back to the next generation. On-Demand Capacity Reservations with open instance eligibility are used automatically.

Lifecycle: `PublishToLatestPublished: true` publishes `$LATEST.PUBLISHED`. Lambda then starts `MinExecutionEnvironments` environments, which launches GPU instances. Unqualified invocations, including those from the event source mapping, go to `$LATEST.PUBLISHED`. With `MinExecutionEnvironments: 0` the function scales to zero. The first invocation after that waits while an instance starts (about 2.5 minutes in this pattern). The event source mapping keeps the message and retries it.

## 🔬 Verification Results (deployed to ap-northeast-1)

Deployed with `cdk deploy` on 2026-11-30 in an account with an 8 vCPU G-instance quota, checked with `test-inference.sh` and the capacity provider system logs (`/aws/lambda/capacity-provider/<name>`), then destroyed.

### Deployment

| Step (capacity provider log, UTC) | Time | Elapsed |
|-----------------------------------|------|---------|
| Function version activation starts | 11:40:25 | 0 s |
| `Launching instance` (`g4dn.2xlarge`, ap-northeast-1c) | 11:40:29 | 4 s |
| `Launched g4dn.2xlarge instance` | 11:41:05 | 40 s |
| `Execution environment created` (image pull + init of 4 workers) | 11:42:50 | 2 min 25 s |
| `Function version is active`, stack resource complete | 11:42:51 / 11:44:29 | |

- **The first try failed** with `The requested maximum vCPU count 8 is below the recommended minimum` on `AWS::Lambda::CapacityProvider`. The CloudFormation schema allows 2, but the API needs 12 or more (the aws-cdk-lib L2 validation of 12 matches the API). With 12, only one 8 vCPU instance can run anyway, because the function's `maxExecutionEnvironments` is 1 and EC2 enforces the 8 vCPU quota. The log showed `Scale-out blocked: capacity provider's maximum vCPU reached` (`currentVCPU 8, vCPULimit 12`) right after activation.
- **Lambda picked `g4dn.2xlarge`, not `g6.2xlarge`.** With `AcceleratorMemorySize: 16`, the smallest GPU that fits (T4, 16 GB) wins over the newest generation. To get an L4, set `AcceleratorMemorySize: 24` or allow only `g6.*`.
- **`AcceleratorConfig` was applied** (`get-function-configuration --debug` shows `"AcceleratorConfig":{"AcceleratorCount":null,"AcceleratorMemorySize":16}`), but AWS CLI 2.38.3 prints `null` because its model does not know the field yet.
- **The instances do not appear in `aws ec2 describe-instances`** (not even with a VPC filter). They are EC2 *managed resources* (`Operator.Principal = scaler.lambda.amazonaws.com`) and are listed only with `--include-managed-resources`. The propagated `Project` / `Environment` tags were on the instance.

### Inference (`./test-inference.sh`)

| Run | Upload → all results | Batch sizes seen | Batch inference time (warm) |
|-----|----------------------|------------------|-----------------------------|
| 8 images | 28 s | 1–3 | 1 image 9 ms, 2 images 14 ms, 3 images 20 ms |
| 64 images | 42 s (uploads are sequential) | 1–4 | 4 images 23 ms |

- All results had `"gpuName": "Tesla T4"`, `"device": "cuda"`. The DLQ stayed empty.
- Four worker PIDs (`PerExecutionEnvironmentMaxConcurrency: 4`), each with its own init: `initMs` 1,662–1,776 ms (ResNet-50 load + CUDA warm-up). The first batch of each worker took 53–71 ms, later ones 9–23 ms.
- GPU memory used (`GPUMemoryUsed`, capacity provider): 1.25 GB for 4 workers. `GPUUtilization` stayed below 1% (one-minute average); ResNet-50 at this rate leaves the T4 idle.
- Batches stayed small (≤ 4) because the event source mapping spreads messages across the 4 concurrent slots. Larger GPU batches need more traffic than slots, or a lower `PerExecutionEnvironmentMaxConcurrency`.
- Metrics available under `AWS/Lambda` with `CapacityProviderName`: `GPUUtilization`, `GPUMemoryUtilization`, `GPUMemoryUsed`, `GPUPowerUtilization`, `GPUAllocated`, `GPUAvailable`, plus `ExecutionEnvironmentGPU*`, `vCPU*`, `Memory*`, `ExecutionEnvironmentConcurrency*`.

### Scale to zero and back

`put-function-scaling-config --qualifier '$LATEST.PUBLISHED' --function-scaling-config MinExecutionEnvironments=0,MaxExecutionEnvironments=1` at 11:48:53, last invocation about 11:47:

| Event | Time (UTC) |
|-------|------------|
| Scaling config updated | 11:49:07 |
| `Execution environment is being terminated` | 12:05:07 (about 16 min later) |
| `Workers scaling to zero` / Lambda logs `Terminated i-...` | 12:06:06–12:06:07 |
| EC2 state `shutting-down` | 12:06:19 |
| EC2 state `terminated` | 12:12:50 (6.5 min later) |

An image uploaded at 12:06:24 (zero environments):

- Lambda tried to launch at 12:07:09 and every 20 seconds after that, rotating 1a/1d/1c, and failed each time with **`You have requested more vCPU capacity than your current vCPU limit of 8 allows`**: the `shutting-down` instance still counted against the quota.
- After the old instance reached `terminated`, the launch at 12:13:50 succeeded (12:14:24), the environment was created at 12:16:20, and the result arrived 597 s after the upload.
- **With quota to spare, a cold start from zero is about 2.5 minutes** (34 s launch + about 1 min 55 s environment creation). If you scale to zero, keep the G-instance quota at two instances' worth or more, or a quick relaunch waits for the old instance to finish terminating.
- EC2 bills an instance until it enters `shutting-down`, so the 6.5 minutes of termination are not billed, but they still hold the quota.

### Cost of this verification

Two `g4dn.2xlarge` instances for about 26 min + 20 min ≈ 0.77 h × $1.114 (On-Demand + 9.75%) ≈ **$0.86**, plus endpoints, logs and ECR storage (a few cents).

## 🎯 Design Decisions & Best Practices

### 1. A dedicated GPU capacity provider with three generations

```typescript
// parameters/dev-params.ts
capacity: {
  allowedInstanceTypes: ['g6.2xlarge', 'g5.2xlarge', 'g4dn.2xlarge'], // L4 24 GB, A10G 24 GB, T4 16 GB
  maxVCpuCount: 12, // Lambda API minimum
},
gpuFunction: { acceleratorMemorySizeGiB: 16, maxExecutionEnvironments: 1, /* ... */ },
```

- **Why three families:** GPU capacity in one AZ is often short. Listing three generations of the same size lets Lambda fall back without failing the deployment. `AcceleratorMemorySize: 16` keeps `g4dn` (16 GB T4) eligible. With 24, only G5 and G6 would remain.
- **Why the same size (2xlarge):** All three have 8 vCPU and 32 GiB, so one instance fits an 8 vCPU quota whichever family is chosen, and `maxExecutionEnvironments: 1` keeps it to one. The host memory and vCPU of the execution environment fit on any of them.
- **Trade-off:** with `AcceleratorMemorySize: 16` Lambda chose `g4dn.2xlarge`, the cheapest type ($1.015/h vs $1.418/h for `g6.2xlarge` in Tokyo) and the slowest GPU. For an L4, set `AcceleratorMemorySize: 24` (drops g4dn) or allow only `g6.*`.
- **`GpuCapacityProvider` construct** validates the instance families (GPU only, no `g4dn.metal`) and the vCPU range before synthesis.

### 2. Escape hatches for what aws-cdk-lib does not model yet

aws-cdk-lib 2.277.0 (2026-11-13) predates the GPU launch. The CloudFormation registry schema already has both settings.

| Gap | Fix in this pattern |
|-----|---------------------|
| `CfnFunction` has no `acceleratorConfig` | `addPropertyOverride('AcceleratorConfig', { AcceleratorMemorySize: 16 })`. Without it the function is placed as a CPU function and finds no GPU. |
| The schema bundled with aws-cdk-lib (`@aws-cdk/core:validateAgainstDefaultRules`) rejects `AcceleratorConfig` with `F3002 Additional properties are not allowed` | `Validations.of(cfnFunction).acknowledge({ id: 'CloudFormation-Validate::F3002', ... })`, scoped to that resource only |
| `TargetTrackingScalingPolicy` has only `cpuUtilization()` | Write `CapacityProviderScalingConfig` (`MaxVCpuCount`, and `ScalingMode: Manual` + `LambdaCapacityProviderAverageGPUUtilization` when `targetGpuUtilization` is set) with `addPropertyOverride` |

Not a CDK gap: the L2 rejects `maxVCpuCount` below 12, and so does the Lambda API (`The requested maximum vCPU count 8 is below the recommended minimum`), although the CloudFormation schema says 2. `GpuCapacityProvider` validates 12–15000.

The L2 is still used for the rest: the operator role (`AWSLambdaManagedEC2ResourceOperator`), `addFunction()` (capacity provider config, `PublishToLatestPublished`, `FunctionScalingConfig`) and tag propagation. When aws-cdk-lib adds the properties, only the two constructs change.

### 3. Bake the model into the image; no internet egress

The base image sets `TORCH_HOME=/tmp/torch`, so torchvision downloads weights at runtime by default. The capacity provider subnets have no route to the internet, so the Dockerfile sets `TORCH_HOME=/opt/torch` and downloads ResNet-50 during the build.

```dockerfile
FROM public.ecr.aws/lambda/deep-learning-containers/pytorch:cuda@sha256:b952...
ENV TORCH_HOME=/opt/torch
RUN python -c "from torchvision.models import resnet50, ResNet50_Weights; resnet50(weights=ResNet50_Weights.IMAGENET1K_V2)"
```

- **Pinned by digest:** the `cuda` tag moves. A digest keeps rebuilds reproducible.
- **Larger models:** weights larger than about 1 GB are better streamed from S3 (`s3torchconnector` is in the base image) through the S3 gateway endpoint than baked into the image.

### 4. One SQS batch = one GPU batch

GPU throughput grows with batch size, while the per-invocation overhead stays the same. The handler stacks up to 8 images into one tensor and runs one forward pass. `ReportBatchItemFailures` keeps a single unreadable object from making the whole batch retry. The handler warms up the CUDA kernels during init, so the first real invocation does not pay for them.

### 5. Concurrency: 4 workers, 4 model copies

`PerExecutionEnvironmentMaxConcurrency: 4` (the GPU default). In Python each slot is a separate worker process with its own copy of ResNet-50 on the GPU (about 100 MB each), so 4 copies fit easily in 16 GB. For a model that takes most of the GPU memory, lower the concurrency or run one model server process and forward requests to it locally.

### 6. Isolated VPC with endpoints

| Traffic | Path |
|---------|------|
| `s3:GetObject` (images) | S3 gateway endpoint (no charge) |
| `dynamodb:BatchWriteItem` | DynamoDB gateway endpoint (no charge) |
| Function and capacity provider logs | CloudWatch Logs interface endpoint (3 AZs) |
| SQS polling, image pull | Done by the Lambda service, not from the VPC |

A NAT gateway would cost more than the interface endpoint ($0.062/h per AZ plus data processing in Tokyo) and would open egress to the internet that this workload does not need.

### 7. Keep one environment warm in dev; scale to zero when idle

`minExecutionEnvironments: 1` keeps one GPU instance running, so an upload is processed within seconds. Setting it to `0` stops the GPU charge when the queue is empty. The trade-off is a cold start of several minutes on the next upload, which SQS absorbs by retrying the message. For a nightly batch, an EventBridge Scheduler universal target (`lambda:putFunctionScalingConfig`) can switch between 0 and 1 on a schedule.

## 🏛️ Well-Architected Alignment

| Pillar | Implementation |
|--------|---------------|
| **Operational Excellence** | All settings in typed `EnvParams` with construct-level validation; CloudWatch dashboard of capacity provider GPU metrics; structured JSON logs (`init` / `batch` events); `test-inference.sh` operational check; image pinned by digest. |
| **Security** | No internet egress (isolated subnets, VPC endpoints only); function role limited to `s3:GetObject*` on `input/*` and write access to one table; SSE on S3/SQS/DynamoDB; TLS-only bucket and queue policies; S3 access logs; VPC flow logs (rejected traffic); operator role uses the AWS managed policy for the service. |
| **Reliability** | Three AZs and three instance generations widen the GPU capacity pool; SQS buffering with DLQ and alarm; partial batch failures; DynamoDB PITR; init timeout covers model load. |
| **Performance Efficiency** | Batched GPU inference; CUDA warm-up in init; weights in the image (no runtime download); GPU-utilization-based scaling; per-environment concurrency. |
| **Cost Optimization** | `MaxVCpuCount` caps the fleet; `minExecutionEnvironments: 0` for scale-to-zero; gateway endpoints instead of NAT; Savings Plans / Reserved Instances apply to the EC2 part; on-demand DynamoDB; lifecycle expiry on inputs and logs. |
| **Sustainability** | Instances run only while there is work (scale to zero); newer GPU generations first (better performance per watt); batching keeps the GPU busy instead of running many idle environments. |

## 💰 Cost Optimization

### Unit prices (ap-northeast-1, AWS Price List API, 2026-11)

| Item | Price |
|------|-------|
| `g6.2xlarge` On-Demand (8 vCPU, 32 GiB, L4 24 GB) | $1.4178/h |
| `g5.2xlarge` On-Demand (8 vCPU, 32 GiB, A10G 24 GB) | $1.7578/h |
| `g4dn.2xlarge` On-Demand (8 vCPU, 32 GiB, T4 16 GB) | $1.0150/h |
| LMI management fee | 9.75% of the On-Demand price (`g6.2xlarge`: $0.1382/h, `g5.2xlarge`: $0.1714/h, `g4dn.2xlarge`: $0.0990/h) |
| LMI requests | $0.20 per million |
| VPC interface endpoint | $0.014/h per AZ + $0.01/GB |

Formula: `instance hours x On-Demand price x 1.0975 + requests x $0.0000002 + endpoints + small services`. There is no duration (GB-second) charge for LMI functions.

### Estimated Monthly Costs

#### Always on (`minExecutionEnvironments: 1`, 730 h, `g6.2xlarge`)

| Item | Calculation | Monthly |
|------|-------------|---------|
| GPU instance + management fee | 730 h x $1.4178 x 1.0975 | $1,135.91 |
| CloudWatch Logs interface endpoint | 3 AZ x 730 h x $0.014 | $30.66 |
| Requests | 1M invocations x $0.20/M | $0.20 |
| CloudWatch dashboard, alarm | | $3.10 |
| S3, SQS, DynamoDB, logs | light usage | < $2 |
| **Total** | | **≈ $1,172** |

On `g4dn.2xlarge` the instance line is 730 h x $1.015 x 1.0975 = $813.18 (total ≈ $849).

#### Scale to zero (`minExecutionEnvironments: 0`, about 2 h of GPU time per day)

| Item | Calculation | Monthly |
|------|-------------|---------|
| GPU instance + management fee | 60 h x $1.4178 x 1.0975 | $93.36 |
| Interface endpoint, dashboard, others | as above | ≈ $36 |
| **Total** | | **≈ $129** |

### Cost levers

- **Scale to zero** is the largest lever. It is not immediate: in the verification the idle environment was terminated about 16 minutes after `MinExecutionEnvironments` was set to 0, and the instance a minute later. Budget for that tail per idle period.
- **Keep `AcceleratorMemorySize` at the smallest value that fits the model.** Lambda picks the smallest GPU that satisfies it (here the cheapest type, `g4dn.2xlarge`), so a larger value moves you to more expensive instances.
- **Savings Plans / Reserved Instances** apply to the EC2 part (the management fee does not change).
- **Remove the CloudWatch Logs interface endpoint** ($30.66/month) only if you accept losing function logs. Use one AZ for the endpoint in dev to cut it to $10.22.

## 🔒 Security Considerations

### Implemented

- **Network:** instances run in isolated subnets with no NAT gateway or internet gateway. The security group has no inbound rules. VPC flow logs record rejected traffic.
- **IAM:** the function role can read only `input/*` of the image bucket and write only to the result table, plus `AWSLambdaBasicExecutionRole` for logs. The capacity provider operator role trusts `lambda.amazonaws.com` and has only `AWSLambdaManagedEC2ResourceOperator`.
- **Encryption:** S3 (SSE-S3), SQS (SSE-SQS), DynamoDB (AWS owned key), EBS of the managed instances (AWS managed key; set `kmsKey` on the capacity provider for a customer managed key).
- **Transport:** `enforceSSL` on the bucket and both queues.
- **Supply chain:** the base image is the Lambda-provided image, pinned by digest.
- **Audit:** S3 server access logs to a separate bucket (90-day expiry).

### Operational notes

- Deploying needs `lambda:PassCapacityProvider` on the capacity provider ARN in addition to the usual Lambda permissions. The CDK CloudFormation execution role has it; a restricted pipeline role may not.
- Lambda uses the service-linked role `AWSServiceRoleForLambda` to manage the instances.
- The instances are in your account as EC2 managed resources (`Operator.Principal = scaler.lambda.amazonaws.com`). `ec2 describe-instances` lists them only with `--include-managed-resources`. You cannot log in to them or change them.

### CDK Nag

`AwsSolutionsChecks` runs in `test/compliance/cdk-nag.test.ts` for both scaling modes. Suppressions, each with a reason in the test:

| Rule | Resource | Reason |
|------|----------|--------|
| IAM4 | Capacity provider operator role | `AWSLambdaManagedEC2ResourceOperator` is the AWS managed policy the service requires |
| IAM4 | Function role, S3 notification handler | `AWSLambdaBasicExecutionRole` (logs only) |
| IAM5 | Function policy | `grants.read(fn, 'input/*')` read actions scoped to one bucket and prefix |
| EC23 | Logs endpoint security group | The rule cannot evaluate the VPC CIDR token (cdk-nag v2 reported this as `CdkNagValidationFailure`); ingress is HTTPS from the VPC CIDR only |

## 📋 Prerequisites

- **EC2 quota "Running On-Demand G and VT instances" (L-DB2E81BA) of at least 8 vCPU** in the target Region. The default is **0**, and the capacity provider cannot launch anything until it is raised. Request it in advance; approval can take hours to days.

  ```bash
  aws service-quotas get-service-quota --service-code ec2 --quota-code L-DB2E81BA --region ap-northeast-1
  aws service-quotas request-service-quota-increase --service-code ec2 --quota-code L-DB2E81BA --desired-value 8 --region ap-northeast-1
  ```

- A Region where both Lambda Managed Instances and the allowed G-series types are available (ap-northeast-1 is used here)
- AWS CLI v2 with a profile named `${PROJECT}-${ENV}`; `aws lambda get-capacity-provider` requires a recent CLI (2.38 was used)
- Docker with `linux/amd64` builds (the image is about 9.5 GB uncompressed and 5 GB compressed; the first `cdk deploy` uploads it to the CDK asset repository)
- Node.js 22+, `aws-cdk-lib` ≥ 2.276.0 (L2 `CapacityProvider`)
- `jq`, `curl` for `test-inference.sh`

## 🚀 Deployment Guide

```bash
cd infrastructure
npm install

export PROJECT=myproject
export ENV=dev

npm run bootstrap -w workspaces/lambda-managed-instances-gpu   # first time per account/region
npm run diff -w workspaces/lambda-managed-instances-gpu
npm run stage:deploy:all -w workspaces/lambda-managed-instances-gpu
```

The function resource completes only after `$LATEST.PUBLISHED` is active, which includes launching the first GPU instance and pulling the image (about 5 minutes for the function resource in the verification; the first image upload to ECR took about 2.5 minutes).

Outputs: `BucketName`, `InputPrefix`, `ResultTableName`, `QueueUrl`, `DeadLetterQueueUrl`, `FunctionName`, `CapacityProviderName`, `DashboardName`.

## Usage

```bash
# Upload images and wait for the results (sample image is downloaded when --image is omitted)
./test-inference.sh --project myproject --env dev
./test-inference.sh --project myproject --env dev --count 32 --cleanup
./test-inference.sh --project myproject --env dev --image ./cat.jpg --image ./car.png

# Manual
aws s3 cp ./cat.jpg s3://<BucketName>/input/cat.jpg
aws dynamodb get-item --table-name <ResultTableName> --key '{"objectKey":{"S":"input/cat.jpg"}}'

# Which instances did Lambda launch?
aws lambda get-capacity-provider --capacity-provider-name <CapacityProviderName>
aws ec2 describe-instances --include-managed-resources --filters Name=tag:Project,Values=myproject Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].[InstanceId,InstanceType,Placement.AvailabilityZone]' --output table
```

## 🧪 Testing Strategy

```
test/
├── compliance/cdk-nag.test.ts              # AwsSolutions pack, Auto and Manual GPU scaling
├── helpers/stack.ts                        # builds the stack with the cdk.json feature flags
├── parameters/test-params.ts               # deterministic Environment.TEST params
├── snapshot/snapshot.test.ts               # template + resource-count snapshots
└── unit/
    ├── lambda-managed-instances-gpu-stack.test.ts  # capacity provider, AcceleratorConfig, ESM, VPC, observability
    └── validation.test.ts                          # construct-level parameter validation
```

```bash
npm test -w workspaces/lambda-managed-instances-gpu                # 40 tests
npm run test:snapshot:update -w workspaces/lambda-managed-instances-gpu
```

The test helper loads the `cdk.json` feature flags, so `validateAgainstDefaultRules` and the S3 access log behavior match a real synth. Docker images are not built in tests.

The handler can be checked without a GPU (it falls back to CPU) by running the image locally with a read-only root file system:

```bash
docker build --platform linux/amd64 -t lmi-gpu-inference:local src/inference
docker run --rm --read-only --tmpfs /tmp -e TABLE_NAME=t --entrypoint python lmi-gpu-inference:local -c "import handler; print(handler.DEVICE, handler.INIT_MS)"
```

## ⚙️ Customization

### Bigger models

Raise `acceleratorMemorySizeGiB` to 24 (drops `g4dn`) or 48 (allow `g6e.*`). Raise `memorySizeMiB`, and make sure the allowed instance has enough host memory after Lambda's reservation. Stream large weights from S3 instead of baking them in.

### Scale with GPU utilization

```typescript
capacity: { allowedInstanceTypes: [...], maxVCpuCount: 32, targetGpuUtilization: 60 },
gpuFunction: { ..., minExecutionEnvironments: 0, maxExecutionEnvironments: 4 },
```

`MaxVCpuCount` and the G-instance quota must cover `maxExecutionEnvironments` instances.

### LLM inference with vLLM

Use `public.ecr.aws/lambda/deep-learning-containers/vllm:cuda` as the image. It needs no handler and reads `MODEL_ID` (default `Qwen/Qwen2.5-0.5B-Instruct`). The model download then needs either an S3 copy of the weights through the gateway endpoint or a NAT gateway.

### Faster cold starts with SOCI

LMI container functions can lazy-load images with a SOCI index (manifest v2). The image must be built with a SOCI index and the function must point at the SOCI tag. `DockerImageAsset` does not create SOCI indexes, so this is a separate build step.

## 🔧 Troubleshooting

### `cdk deploy` waits on the function, then fails with insufficient capacity or a quota error

The G-instance vCPU quota is 0 by default. Check `L-DB2E81BA` (see Prerequisites). If a relaunch after scaling to zero fails with `You have requested more vCPU capacity than your current vCPU limit of 8 allows` in the capacity provider log, the previous instance is still `shutting-down` and holds the quota (6.5 minutes in the verification); Lambda keeps retrying every 20 seconds and succeeds once it is gone.

### `The requested maximum vCPU count 8 is below the recommended minimum`

The Lambda API rejects `MaxVCpuCount` below 12, although the CloudFormation schema allows 2. Use 12 or more and cap the instance count with `maxExecutionEnvironments` (and the EC2 quota) instead.

### `cdk synth` fails with `F3002 Additional properties are not allowed ('AcceleratorConfig' was unexpected)`

The schema bundled with aws-cdk-lib predates GPU support. `GpuInferenceFunction` acknowledges this for its own resource; if you copy the override elsewhere, copy the acknowledgement too.

### `maxVCpuCount must be between 12 and 15000`

The validation in `GpuCapacityProvider` (and in the L2 `CapacityProvider`), matching the Lambda API minimum above.

### `get-function-configuration` shows `"AcceleratorConfig": null`

AWS CLI 2.38.3 does not know the field yet and drops it. Check the raw response with `--debug` (`"AcceleratorConfig":{"AcceleratorCount":null,"AcceleratorMemorySize":16}`) or the deployed template.

### `aws ec2 describe-instances` shows no GPU instance

Add `--include-managed-resources`. Lambda Managed Instances are EC2 managed resources and are hidden by default, even with a VPC or tag filter.

### `InvalidParameterValueException` on `CreateFunction` about accelerator memory

No allowed instance type has a GPU with at least `AcceleratorMemorySize` GB. For example, 24 with only `g4dn.*` allowed.

### Results contain `"device": "cpu"`

`AcceleratorConfig` is missing from the function, so it runs on a CPU environment. Check the deployed template or `get-function-configuration --debug` (see above).

### Messages stay in the queue after scaling to zero

Expected for the first minutes: the event source mapping holds the message while an instance starts (about 2.5 minutes with quota to spare, 10 minutes in the verification when the old instance still held the quota). If messages end up in the DLQ, raise `maxReceiveCount` or keep `minExecutionEnvironments: 1`.

### The function logs nothing

The CloudWatch Logs interface endpoint is missing or its security group does not allow HTTPS from the VPC CIDR.

## 🧹 Clean-up

```bash
npm run stage:destroy:all -w workspaces/lambda-managed-instances-gpu
```

Lambda terminates the instances when the function and the capacity provider are deleted (in the verification the stack deletion took about 10 minutes and the instance reached `terminated` during it). Check that no G-series instance with the project tags remains:

```bash
aws ec2 describe-instances --include-managed-resources --filters Name=tag:Project,Values=myproject Name=instance-state-name,Values=pending,running \
  --query 'Reservations[].Instances[].InstanceId'
```

The capacity provider's system log group (`/aws/lambda/capacity-provider/<name>`) is created by the service, not by CloudFormation, and remains after `cdk destroy`. Delete it with `aws logs delete-log-group`.

The CDK asset repository keeps the 5 GB image; delete old images from `cdk-*-container-assets-*` if you do not need them.

## 📚 References

- [What's New: AWS Lambda adds support for GPU instances on Lambda Managed Instances](https://aws.amazon.com/about-aws/whats-new/2026/11/aws-lambda-gpu-managed-instances/)
- [Lambda Managed Instances: GPU functions](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu.html)
- [GPU base images](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu-base-images.html)
- [GPU scaling](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu-scaling.html)
- [GPU monitoring](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu-monitoring.html)
- [Capacity providers](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-capacity-providers.html)
- [Networking for Lambda Managed Instances](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-networking.html)
- [SOCI lazy loading](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-seekable-oci.html)
- [AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/)

---

**Level**: 300 | **Services**: Lambda Managed Instances (GPU), Amazon EC2 G-series, Amazon S3, Amazon SQS, Amazon DynamoDB, Amazon VPC, Amazon CloudWatch
