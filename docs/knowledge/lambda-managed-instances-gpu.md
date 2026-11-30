# Lambda Managed Instances with GPUs — IaC Gaps, Quotas, Base Images, Pricing

GPU support for Lambda Managed Instances (LMI) was announced 2026-11-18. Found while
building [`lambda-managed-instances-gpu`](../../infrastructure/workspaces/lambda-managed-instances-gpu/)
on 2026-11-19 and deploy-verified there on 2026-11-30 (ap-northeast-1, 8 vCPU G-instance
quota, `g6.2xlarge` / `g5.2xlarge` / `g4dn.2xlarge` allowed, `AcceleratorMemorySize: 16`).
Timings are single runs.

Sources:
[What's New](https://aws.amazon.com/about-aws/whats-new/2026/11/aws-lambda-gpu-managed-instances/) /
[GPU functions](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu.html) /
[GPU base images](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu-base-images.html) /
[GPU scaling](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu-scaling.html) /
[GPU monitoring](https://docs.aws.amazon.com/lambda/latest/dg/lambda-managed-instances-gpu-monitoring.html)

## aws-cdk-lib gaps (2.277.0, released 2026-11-13), and one that is not a gap

The registry schema already had everything in ap-northeast-1 and us-east-1 on 2026-11-19
(`aws cloudformation describe-type --type RESOURCE --type-name AWS::Lambda::Function`
shows `AcceleratorConfig { AcceleratorMemorySize: integer, required }`). The gaps are
in aws-cdk-lib:

1. **`CfnFunction` has no `acceleratorConfig`.** Use
   `cfnFunction.addPropertyOverride('AcceleratorConfig', { AcceleratorMemorySize: 16 })`.
   With `@aws-cdk/core:validateAgainstDefaultRules: true` (in the repo's `cdk.json`),
   synth then fails on the bundled schema:
   **`ERROR AcceleratorConfig: Additional properties are not allowed ('AcceleratorConfig' was unexpected) (CloudFormation Validate)` / `Acknowledge with 'CloudFormation-Validate::F3002'`**.
   Fix: `cdk.Validations.of(cfnFunction).acknowledge({ id: 'CloudFormation-Validate::F3002', reason })`
   on that resource only (same mechanism as `ecs-gateway.md`'s `GatewayConnectors`).
2. **`MaxVCpuCount` minimum: the schema says 2, the Lambda API says 12.** The L2
   `CapacityProvider` throws `maxVCpuCount must be between 12 and 15000`. Bypassing it
   with an override and deploying 8 failed at the API:
   **`The requested maximum vCPU count 8 is below the recommended minimum. Increase the vCPU count or reduce current usage and try again. (Service: Lambda, Status Code: 400 ...) HandlerErrorCode: InvalidRequest`**.
   12 deployed fine. So the L2 is right and the registry schema is too loose. With an
   8 vCPU quota, use 12 and cap the fleet with `maxExecutionEnvironments` (EC2 also
   refuses anything past the quota). The capacity provider log then shows
   `Scale-out blocked: capacity provider's maximum vCPU reached` (`currentVCPU 8, vCPULimit 12`).
3. **`TargetTrackingScalingPolicy` only has `cpuUtilization()`.** The schema enum
   `CapacityProviderPredefinedMetricType` is `LambdaCapacityProviderAverageCPUUtilization`
   and **`LambdaCapacityProviderAverageGPUUtilization`**. Write
   `{ ScalingMode: 'Manual', ScalingPolicies: [{ PredefinedMetricType: 'LambdaCapacityProviderAverageGPUUtilization', TargetValue: 60 }] }`
   with `addPropertyOverride('CapacityProviderScalingConfig', {...})` (the L2 omits the
   block when neither `maxVCpuCount` nor `scalingOptions` is set, so it does not collide).

The rest of the L2 works for GPU functions: default operator role (trusts
`lambda.amazonaws.com`, managed policy `AWSLambdaManagedEC2ResourceOperator`), and
`capacityProvider.addFunction(fn, {...})`, which writes `CapacityProviderConfig`,
`PublishToLatestPublished` and `FunctionScalingConfig` on the `CfnFunction`.
`addFunction` also emits an Info annotation
`aws-lambda:Function.CapacityProviderConfiguration` ("cannot be removed from a function, only modified").
Create-only on the capacity provider: `CapacityProviderName`, `VpcConfig`,
`InstanceRequirements`, `PermissionsConfig`, `KmsKeyArn` (changing allowed instance types replaces it).

## Verified runtime behavior (2026-11-30)

- **Smallest GPU beats newest generation.** With g6/g5/g4dn 2xlarge allowed and
  `AcceleratorMemorySize: 16`, Lambda launched `g4dn.2xlarge` (T4, 16 GB) twice, in 1c
  and later 1d — never g6. The docs' "latest generation with the smallest GPU" is applied
  smallest-GPU first. Use 24 or allow only `g6.*` to get L4.
- **Instances are hidden from `ec2 describe-instances`.** They are EC2 managed resources
  (`Operator.Managed: true`, `Operator.Principal: scaler.lambda.amazonaws.com`). A VPC or tag
  filter returns nothing; `aws ec2 describe-instances --include-managed-resources` lists them.
  Querying by `--instance-ids` also works. Propagated tags (`PropagateTags: Explicit`) are on them.
- **AWS CLI 2.38.3 prints `"AcceleratorConfig": null`** in `get-function-configuration` even
  though the API returns `"AcceleratorConfig":{"AcceleratorCount":null,"AcceleratorMemorySize":16}`
  (seen with `--debug`). Note the extra `AcceleratorCount` field.
- **Deploy timeline** (capacity provider system log `/aws/lambda/capacity-provider/<name>`):
  activation 0 s → `Launching instance` 4 s → `Launched` 40 s → `Execution environment created`
  2 min 25 s (5 GB image + init) → `Function version is active`. The `AWS::Lambda::Function`
  resource took 5 min 15 s in CloudFormation.
- **Scale to zero is slow and holds the quota.** After `put-function-scaling-config ... MinExecutionEnvironments=0`
  (last invocation about 2 min earlier), the environment was terminated **16 min** later;
  Lambda logged `Terminated i-...` a minute after that, but EC2 kept the instance in
  `shutting-down` for **6.5 min**. During that time a new launch for the next upload failed
  every 20 s (rotating AZs) with **`You have requested more vCPU capacity than your current vCPU limit of 8 allows for the instance bucket ...`**.
  Result for that upload: 597 s. Once the quota was free: launch 34 s + environment 1 min 55 s
  ≈ **2.5 min cold start from zero**. For scale-to-zero, keep the quota at two instances or more.
- **Event source mapping (SQS) works with an LMI GPU function**, unqualified function ARN
  (goes to `$LATEST.PUBLISHED`). The message waiting through the cold start was not sent to
  the DLQ (visibility timeout 360 s, `maxReceiveCount` 5).
- **Python concurrency = processes.** `PerExecutionEnvironmentMaxConcurrency: 4` gave 4 PIDs,
  each running module init (ResNet-50 load + CUDA warm-up 1.7 s). GPU memory for 4 copies:
  1.25 GB (`GPUMemoryUsed`). SQS batches were spread across the 4 slots (≤ 4 images each).
- **Metrics** under `AWS/Lambda`, dimension `CapacityProviderName`: `GPUUtilization`,
  `GPUMemoryUtilization`, `GPUMemoryUsed`, `GPUPowerUtilization`, `GPUAllocated`, `GPUAvailable`,
  `CPUUtilization`, `MemoryUtilization`, `vCPUAllocated`, `vCPUAvailable`, `MemoryAllocated`,
  `MemoryAvailable`, plus `ExecutionEnvironment*` variants (GPU, CPU, memory, concurrency).

## G-instance quota is 0 by default, and the increase is not automatic

`Running On-Demand G and VT instances` (`--service-code ec2 --quota-code L-DB2E81BA`)
returned **0.0** in both ap-northeast-1 and us-east-1 for an account that had never run
G instances. A request for 8 vCPU went from `PENDING` to **`CASE_OPENED`** (a support
case) instead of being auto-approved. Request it before the first `cdk deploy`; with
0 the capacity provider cannot launch anything.

## The PyTorch base image (`public.ecr.aws/lambda/deep-learning-containers/pytorch:cuda`)

Inspected 2026-11-19 (digest `sha256:b9521b1134f4e4c119241ad6ee48730a29523799325f9a13dec979dad6bed578`):

- 26 layers, **5.07 GB compressed / 9.48 GB unpacked** (`base:cuda` is 1.64 GB compressed).
  The first `cdk deploy` pushes all of it to the CDK container asset repository.
- Python 3.13, torch 2.14.1+cu130, CUDA 13.0, torchvision 0.29.1, Pillow, boto3 1.40 included.
- `ENTRYPOINT ["/lambda_entrypoint.sh","python","-m","awslambdaric"]`, `CMD ["handler.handler"]`,
  `WORKDIR /var/task`, `LAMBDA_TASK_ROOT=/var/task`.
- **`TORCH_HOME=/tmp/torch`, `HF_HOME=/tmp/huggingface`**: by default torchvision/HF download
  weights into `/tmp` at runtime. In subnets with no internet route, set `TORCH_HOME` to a
  path inside the image and download the weights in a `RUN` step. Running the image with
  `docker run --read-only --tmpfs /tmp` (CPU fallback) confirms nothing else is written.

## Pricing (ap-northeast-1, Price List API, 2026-11-19)

The management fee is a separate usage type per instance type,
`APN1-Lambda-Managed-Instances-<type>-Management-Hours`, and equals **exactly 9.75% of
the EC2 On-Demand price**: `g6.2xlarge` $1.41781 → $0.13824/h, `g5.2xlarge` $1.75776 →
$0.17138/h, `g4dn.2xlarge` $1.015 → $0.09896/h. Requests:
`APN1-Lambda-Managed-Instances-Request` $0.0000002 (same for ARM). No duration charge.
Note that `g4dn.2xlarge` is the cheapest 8-vCPU GPU type, but Lambda prefers the newest
generation in `AllowedInstanceTypes`, so cost-first setups should allow only `g4dn.*`.
