# AWS Service Behaviors — Gotchas Worth Knowing

Things that looked like bugs in this repo's own code until root-caused against real
AWS behavior — kept here so the next workspace that touches these services doesn't
have to rediscover them from scratch.

## Aurora PostgreSQL engine versions get withdrawn from regions

`rds.AuroraPostgresEngineVersion.VER_16_4` was the version several early workspaces in
this repo were written against. AWS withdrew it from `ap-northeast-1` at some point
after those workspaces were authored — deploying against it fails with
`Cannot find version 16.4 for aurora-postgresql` / `CREATE_FAILED`, discovered only at
deploy time, not at `cdk synth`. Confirmed via
`aws rds describe-db-engine-versions --engine aurora-postgresql` that `16.13` is the
lowest currently-offered `16.x` version matching the CDK enum, in this region, as of
this repo's most recent deploy-verifications (September 2026).

**This specific bug recurred three times independently** across `fis-arch-a`,
`fis-arch-c`, and `fis-arch-g` before it started getting caught in code review instead
of a failed deploy — `fis-arch-g`'s `VER_16_4` was caught and fixed *before* deploying,
purely because the failure signature was already documented from the first two
occurrences. **If you're adding or reviewing a new workspace that provisions Aurora,
grep for `VER_16_4` (or any hardcoded old minor version) before deploying** — it's a
known, recurring trap, not a one-off.

## CDK's default NAT instance provider can pass every health check while doing nothing

(`fis-arch-a-ecs-aurora`, and the shared `alb-keycloak-auth` workspace hit the same
thing) `ec2.NatProvider.instanceV2`'s default userData runs
`yum install iptables-services -y` and configures MASQUERADE on first boot. Paired with
a `T4G.NANO` (0.5GiB RAM) NAT instance — this repo's shared VPC construct defaulted to
that size until the change described under **Fix** below — that `yum install` gets **OOM-killed** on Amazon Linux 2023 often enough to be a real
trap: the EC2 instance boots, passes every EC2/status-check health check, and never
actually NATs anything, because the one command that would have installed `iptables`
never finished.

**Symptom**: resources in a private subnet behind this NAT instance (e.g., ECS tasks
pulling secrets/images) fail with generic connectivity/timeout errors
(`ResourceInitializationError: unable to pull secrets or registry auth: ... context
deadline exceeded`) despite every security group, route table, and NACL check looking
correct. **Root-cause path that actually worked**: `aws ec2 get-console-output
--instance-id <nat-instance-id>` — the boot log shows the OOM kill directly
(`Out of memory: Killed process ... (yum) ...`, followed by
`Failed to enable unit: Unit file iptables.service does not exist.` and
`sudo: /sbin/iptables: command not found`).

**Fix**: `NatType.INSTANCE` in the shared VPC construct
(`infrastructure/common/constructs/vpc/vpc.ts`) now defaults to `T4G.MICRO` (1GiB).
This was a deliberate repo-wide change, verified end-to-end on `ecs-fargate-alb-StackSynthesizer`
(ECS tasks reached ECR through the NAT, ALB returned 200); it changed the committed
snapshots of `alb-keycloak-auth`, `ecs-fargate-alb` and `ecs-fargate-alb-StackSynthesizer`
by exactly one line (`t4g.nano` → `t4g.micro`). Workspaces that set `natInstanceType`
explicitly, or use their own NAT provider (`NatType.CUSTOM_INSTANCE`,
`vpc-natinstance-v2`), are unaffected and must be sized on their own.

**A second trap once you've found the root cause**: an EC2 instance type change via
CDK redeploy is an **in-place update**, not a replacement — and cloud-init's userData
only runs on first boot. Simply changing `instanceType` and redeploying does **not**
re-trigger the failed `yum install`, so an already-broken NAT instance stays broken
even after the "fix" is deployed. Recovering it requires a manual
`aws ec2 terminate-instances` (letting CloudFormation recreate it fresh) or a full
stack teardown+redeploy — a plain `cdk deploy` on top of the existing broken instance
will not fix it.

## First-ever `AWS::CodeStarNotifications::NotificationRule` in an account fails once

`pipeline.notifyOn(...)` creates a CodeStar Notifications rule. In an account that has
never created one, the first `cdk deploy` fails with
`Invalid request provided: AWS::CodeStarNotifications::NotificationRule` and the stack
rolls back to `ROLLBACK_COMPLETE`. The service-linked role
`AWSServiceRoleForCodeStarNotifications` is created asynchronously by that first request,
which races the rule creation. Nothing is wrong with the template: just deploy again
(CDK replaces the `ROLLBACK_COMPLETE` stack). Reproduced in two fresh accounts
(2026-09-26), both times on the `Cicd` stack of `ecs-fargate-alb-StackSynthesizer`.

## Keycloak 26 split its health/metrics endpoints onto a separate management port

(`alb-keycloak-auth`) Keycloak 26.x moved `/health/*` and `/metrics` onto a separate
"management interface," port **9000** by default — not the main HTTP port (8080) that
pre-26 layouts and most tutorials assume. An ALB target-group health check (or a
container's own Docker `HEALTHCHECK`) still pointed at `8080/health/ready` gets a
`404`, which looks like "the app isn't healthy" but is actually "you're asking the
wrong port." Confirmed by exec'ing into the running container
(`aws ecs execute-command`) and curling both ports directly — 8080 404s, 9000 returns
the real health payload.

Side note: the official `quay.io/keycloak/keycloak` image has **no `curl` or `wget`**
at all. `/bin/sh` is symlinked to `/bin/bash` in that image, so a container-level
`HEALTHCHECK` that needs to probe a port from inside the container can fall back to
bash's `/dev/tcp/<host>/<port>` pseudo-device instead of shelling out to a missing
binary.

## Keycloak's `sslRequired: external` rejects admin-API calls that don't originate from inside the VPC

(`alb-keycloak-auth`) This is Keycloak's default security posture working as intended,
not a bug — but it means a documented "run this setup script from your laptop against
the ALB's public DNS" workflow genuinely cannot work once there's no HTTPS listener yet
(e.g., before a custom domain/ACM cert is configured): every realm-scoped admin
endpoint, including the public OIDC discovery document, rejects plain-HTTP requests
from anywhere it doesn't consider "local." Spoofing `X-Forwarded-Proto: https` doesn't
help — the ALB overwrites that header with the real scheme regardless of what the
client sends.

**Fix that doesn't weaken the security setting**: make the request's origin genuinely
local by tunneling through **SSM Session Manager port forwarding** directly to the ECS
task (`aws ssm start-session --document-name AWS-StartPortForwardingSession --target
ecs:<cluster>_<taskId>_<runtimeId>`), then route the setup script's admin-API calls at
`localhost:<forwarded-port>`. From Keycloak's point of view the request is now
genuinely local, so `sslRequired` doesn't apply — nothing about the realm's security
configuration was loosened to make this work.

## Auto Scaling can't tell a network partition from a dead instance

(`fis-arch-g-multiaz-network`, `fis-arch-h-zonal-shift`) When an
`aws:network:disrupt-connectivity` `scope: all` fault makes an ASG instance fail its
target-group health check, Auto Scaling's default behavior treats that exactly the
same as the instance actually being broken: it terminates the "unhealthy" (but
network-partitioned, otherwise perfectly fine) instance and launches a replacement —
**which lands right back in the same, still-partitioned AZ**, because Auto Scaling's
AZ-avoidance logic only engages on a *launch failure* (no capacity, no free subnet
IPs, Spot price over the max), never a post-launch health-check failure. Confirmed via
AWS's own docs
([Auto Scaling benefits for application architecture](https://docs.aws.amazon.com/autoscaling/ec2/userguide/auto-scaling-benefits.html)):

> If the attempt fails, however, Amazon EC2 Auto Scaling attempts to launch the
> instances in another Availability Zone until it succeeds.

— "the attempt" here means the **launch** attempt, not the instance's subsequent
health. A network partition never fails the launch itself.

### ARC zonal shift on Auto Scaling

The documented, deliberate mechanism for making Auto Scaling actually avoid a bad AZ:
[`AvailabilityZoneImpairmentPolicy`](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-autoscaling-autoscalinggroup-availabilityzoneimpairmentpolicy.html)
on the ASG (`ZonalShiftEnabled: true`), combined with an operator-triggered
`aws arc-zonal-shift start-zonal-shift` against the ASG's ARN. Not yet exposed on
`aws-cdk-lib`'s L2 `AutoScalingGroup` (as of 2.270.0) — set it via the L1 escape hatch:
`(asg.node.defaultChild as autoscaling.CfnAutoScalingGroup).availabilityZoneImpairmentPolicy`.

Two behavior modes, and the distinction matters (deploy-verified in `fis-arch-h`):
- **`ReplaceUnhealthy`**: unhealthy instances are still replaced, but while a zonal
  shift is active, "scaling out" (which a replacement launch counts as) happens in
  the healthy AZs — this is the setting that makes capacity actually move away from a
  bad AZ.
- **`IgnoreUnhealthy`**: instances in the shifted AZ are **not replaced at all** while
  the shift is active — no churn, AWS's own recommendation for pre-scaled capacity
  plans that can already tolerate losing one AZ's worth of capacity.

`start-zonal-shift --away-from` takes an AZ **ID** (`apne1-az1`), not the AZ **name**
(`ap-northeast-1a`) — resolve it first with
`aws ec2 describe-availability-zones --filters "Name=zone-name,Values=<name>"`.

## A Bedrock cross-region inference profile ID can look plausible and not exist

`aws-eol-monitor`'s `parameters/dev-params.ts` had `report.bedrockModelId` set to
`apac.anthropic.claude-sonnet-4-5-20250929-v1:0` — a syntactically valid-looking
cross-region inference profile ID (region-group prefix + provider + model + version),
but it does not exist in this account/region. `cdk synth` and unit tests both pass
regardless, since the model ID is just a string to CDK; only a real Bedrock call
surfaces the problem, with a Bedrock-side "on-demand throughput isn't supported" or
model-not-found error. **Confirmed** via
`aws bedrock list-inference-profiles --region ap-northeast-1 --query "inferenceProfileSummaries[].inferenceProfileId"`
— for this model, only `jp.anthropic.claude-sonnet-4-5-20250929-v1:0` and
`global.anthropic.claude-sonnet-4-5-20250929-v1:0` were listed, no `apac.` variant.
A direct `aws bedrock-runtime converse --model-id jp.anthropic.claude-sonnet-4-5-...`
call succeeded once switched to the listed ID. **Before hardcoding any cross-region
inference profile ID in a workspace, verify it against `list-inference-profiles` for
the target account/region** rather than inferring the region-group prefix (`us.`,
`eu.`, `apac.`, `jp.`, ...) from the target region's geography — the actual set of
prefixes offered varies by model and isn't always the one you'd guess.

## IAM for Bedrock cross-region inference profiles must not pin the `foundation-model` region

Granting `bedrock:InvokeModel` on a `foundation-model` ARN scoped to the stack's region fails
with AccessDenied when the model is called through a cross-region inference profile. Two
distinct failures were hit in sequence:

- `global.anthropic.claude-*` profiles resolve to a `foundation-model` ARN with an **empty
  region** (`arn:aws:bedrock:::foundation-model/...`), which a region-scoped statement never
  matches.
- After allowing the empty region, `jp.anthropic.claude-*` profiles were denied on a
  `foundation-model` ARN in a *different* region (`ap-northeast-3`). The routing target can
  change per call, so enumerating regions does not work.

**Fix**: wildcard the region of the `foundation-model` resource and scope by model ID instead;
keep the `inference-profile` resource limited to the stack's region. **Confirmed** by the
AccessDenied messages, which print the exact resource ARN that was denied, and by
`aws bedrock list-inference-profiles` showing the underlying models per profile.

## CDK's `AutoScalingGroup#healthCheck` and L2 property lag behind CloudFormation

Newer CloudFormation properties (like `AvailabilityZoneImpairmentPolicy`, or the
deprecated-but-still-only-option-for-some-cases `HealthCheck.elb`) regularly land on
the L1 `Cfn*` construct before the corresponding L2 construct exposes a typed
convenience property, or with the L2 property already marked deprecated in favor of a
not-yet-released replacement. Check `node_modules/aws-cdk-lib/<service>/lib/*.generated.d.ts`
for the L1 property before assuming something isn't supported — access it via
`<l2construct>.node.defaultChild as Cfn<Type>` and set the property directly.

## CloudTrail with a customer managed KMS key needs an explicit key-policy grant

`cloudtrail.Trail` automatically adds the bucket-policy statements CloudTrail needs
for an existing bucket (`AWSCloudTrailAclCheck`, `AWSCloudTrailWrite`), **but it does
not touch the KMS key policy** when `encryptionKey` is a customer managed key created
outside the construct. Deploying fails with:

```
Invalid request provided: Insufficient permissions to access S3 bucket <bucket> or
KMS key <key-arn>. (Service: CloudTrail, Status Code: 400, ...)
```

**Fix**: grant the key policy explicitly — `kms:GenerateDataKey*` for
`cloudtrail.amazonaws.com`, scoped with a `kms:EncryptionContext:aws:cloudtrail:arn`
condition (`StringLike` against `arn:<partition>:cloudtrail:*:<account>:trail/*`), plus
`kms:DescribeKey`. This matches [AWS's documented CloudTrail KMS key policy
requirements](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/create-kms-key-policy-for-cloudtrail.html).
**Confirmed** via a real `security-baseline` deploy: the `CfnTrail` resource failed
with the exact error above until the two key-policy statements were added, after which
the trail reached `CREATE_COMPLETE` and `aws cloudtrail get-trail-status` showed
`IsLogging: true`.

## `AWS::Config::ConfigurationRecorder` / `AWS::Config::DeliveryChannel` cannot be created with native CloudFormation resources — use `AwsCustomResource`

CloudFormation's own resource handler for `AWS::Config::ConfigurationRecorder` calls
`StartConfigurationRecorder` internally as part of its create-time stabilization check
— but that call needs a delivery channel to already exist
(`NoAvailableDeliveryChannelException: Delivery channel is not available to start
configuration recorder` otherwise). Meanwhile `AWS::Config::DeliveryChannel`'s own
`PutDeliveryChannel` call needs the recorder to already exist
(`NoAvailableConfigurationRecorderException: Configuration recorder is not available
to put delivery channel` otherwise). **Neither declaration order of the two native L1
resources satisfies both requirements** — whichever is created second fails outright,
and whichever is created first eventually fails with
`Resource of type 'AWS::Config::ConfigurationRecorder' ... did not stabilize`
(`HandlerErrorCode: NotStabilized`), because its own internal `StartConfigurationRecorder`
call can never succeed without the (not-yet-created) channel. This is a genuine,
deterministic circular dependency in the AWS resource model, not an eventual-consistency
fluke or an account-specific issue — **reproduced identically in two unrelated AWS
accounts**, confirmed via CloudTrail showing the exact sequence
`PutConfigurationRecorder` (succeeds) → `StartConfigurationRecorder`
(`NoAvailableDeliveryChannelException`) → the recorder getting torn down by
CloudFormation's own rollback before the next stabilization check, which is why a
plain `aws configservice describe-configuration-recorders` run manually right after
a successful `PutConfigurationRecorder` finds the recorder just fine — the native
resource type's *own* internal auto-start call is what's broken, not basic read-after-write
consistency.

**Fix**: skip the native `CfnConfigurationRecorder` / `CfnDeliveryChannel` L1 resources
entirely. Use three `AwsCustomResource` instances (`aws-cdk-lib/custom-resources`) that
call the SDK directly, in the only order that actually works:
`putConfigurationRecorder` → `putDeliveryChannel` → `startConfigurationRecorder`
(`node.addDependency` chained in that order). On delete, also give the
`startConfigurationRecorder` custom resource an `onDelete` that calls
`stopConfigurationRecorder` — deleting the delivery channel while the recorder is still
recording fails with `Failed to delete last specified delivery channel ... because
there is a running configuration recorder`, and because CloudFormation deletes in
reverse dependency order, a stop-on-delete on the *last*-created resource runs before
the channel's own delete automatically. See
`infrastructure/workspaces/security-baseline/lib/constructs/config-construct.ts` for
the full implementation, including the IAM policy (`config:Put/Delete/Start/Stop*`
actions have no resource-level ARNs to scope to, so `Resource: '*'` is correct and
needs a CDK Nag `AwsSolutions-IAM5` suppression with that reasoning) and the
`iam:PassRole` grant the custom resource's Lambda needs for the recorder role.
**Confirmed** end-to-end on a real deploy: `aws configservice
describe-configuration-recorder-status` showed `"recording": true, "lastStatus":
"SUCCESS"` after the stack reached `CREATE_COMPLETE`, and `cdk destroy` tore every
Config resource down cleanly afterward.

## A managed Config rule can require an input parameter the identifier alone doesn't hint at

`config.ManagedRule` with just `identifier: ManagedRuleIdentifiers.ACCESS_KEYS_ROTATED`
synths fine and passes CDK Nag, but fails to deploy with:

```
The required parameter [maxAccessKeyAge] is not present in the inputParameters
(Service: Config, Status Code: 400, ...)
```

Nothing in the CDK type signature or the rule's identifier name signals that this
specific managed rule requires an `inputParameters` entry — most AWS managed rules in
a typical baseline set (`S3_BUCKET_PUBLIC_READ_PROHIBITED`, `CLOUD_TRAIL_ENABLED`,
`ROOT_ACCOUNT_MFA_ENABLED`, etc.) need none, so the trap is easy to miss by analogy.
**Fix**: pass `inputParameters: { maxAccessKeyAge: '90' }` (or whatever rotation window
is appropriate). **Confirmed** by the exact `InvalidRequest` /
`HandlerErrorCode: InvalidRequest` deploy failure on a real stack, which only surfaces
at deploy time — `cdk synth` and unit tests asserting `Source.SourceIdentifier` alone
do not catch a missing required `InputParameters` field.

## Route 53: `test-dns-answer` rejects private hosted zones

Verified while deploy-verifying `route53-failover-health-check` (ap-northeast-1, October 2026).
`aws route53 test-dns-answer` on a private hosted zone fails with `InvalidInput: Cannot send DNS
query to a Private Hosted Zone`. To test a failover record in a private zone, resolve it from
inside the associated VPC (for example a Lambda in an isolated subnet calling `dns.resolveCname`).
Route 53 health checkers still run outside the VPC, so a health check needs a publicly reachable endpoint.
Measured with a 10 s interval, threshold 2 and TTL 10 s: failover 29 s, failback 18 s.

## DynamoDB: a GSI added to an existing table is not readable when CloudFormation finishes

Adding a `GlobalSecondaryIndex` to an existing `AWS::DynamoDB::Table` (found in
`lambda-durable-functions-approval`, October 2026): the table reached `UPDATE_COMPLETE` and the
stack finished, but the index stayed `CREATING` / `Backfilling: true` for about eight more minutes
on a table with a handful of items. Queries during that window fail with
`ValidationException: Cannot read from backfilling global secondary index: <index>` (a 502
through API Gateway). Confirmed with
`aws dynamodb describe-table --query 'Table.GlobalSecondaryIndexes[].{s:IndexStatus,b:Backfilling}'`.
Wait for `ACTIVE` before smoke-testing a new query path, or treat that error as retryable.

## S3 replication: a single rule still needs `Priority`

Found while deploy-verifying `s3-replication-lifecycle` (December 2026). CDK's `Bucket` leaves
`Priority` out when `replicationRules` has one entry. `cdk synth`, the unit tests and cdk-nag all
pass, but the bucket fails to create:

```
Priority must be specified for this version of Cross Region Replication configuration schema.
(Service: S3, Status Code: 400) HandlerErrorCode: InvalidRequest
```

Set `priority: 1` on the rule. Seen with aws-cdk-lib 2.276.0, delete marker replication, RTC and SSE-KMS
on one rule without a filter.

## CDK `SnsTopic` target: adds an unconditional KMS statement for EventBridge

With aws-cdk-lib 2.276.0, `targets.SnsTopic` on a topic with a customer managed key adds
`kms:Decrypt` / `kms:GenerateDataKey*` for `events.amazonaws.com` to the key policy, without `Sid` or
condition (`ops-notification-baseline`). A hand-written statement limited by `aws:SourceAccount` next
to it therefore limits nothing. It also means that removing only your own statement does not break
delivery: check the whole key policy before testing a failure path.

## `cdk deploy --rollback-trigger-alarm-arns A B` silently drops `B`

The CLI defines the option as an array with `nargs: 1` (aws-cdk 2.1146.0 and 2.1152.0). Only the first ARN
belongs to the option; the rest are not reported as an error, and CloudFormation saves and watches only `A`.
Repeat the option for every alarm:

```bash
cdk deploy MyStack --rollback-trigger-alarm-arns "$A" --rollback-trigger-alarm-arns "$B" --monitoring-time-minutes 15
```

Found in `cdk-deploy-rollback-triggers`: the second alarm was in `ALARM` during the monitoring time and the
deployment still succeeded. Check what was saved with
`aws cloudformation describe-stacks --query 'Stacks[0].RollbackConfiguration'`.

`--rollback-trigger-alarm-arns none` clears the triggers but keeps the saved `MonitoringTimeInMinutes`, so
every later deployment still waits for that time with nothing to watch. Add `--monitoring-time-minutes 0`.

A deployment that changes only these options is applied: with an unchanged template the stack still went
through `UPDATE_COMPLETE`, and `RollbackConfiguration` held the new triggers and monitoring time.

## Session Manager: `session/${aws:userid}-*` does not match the sessions of an IAM role

The session ID starts with the role session name (`optest-3p3o...`), while `aws:userid` is
`<role ID>:<session name>`. A policy that limits `ssm:TerminateSession` to the ARN
`session/${aws:userid}-*` therefore denies role users (IAM Identity Center included) their own
sessions. Use `session/*` with a condition on the tag that Session Manager sets:

```json
"StringEquals": { "ssm:resourceTag/aws:ssmmessages:session-id": "${aws:userid}" }
```

Verified in `ec2-ssm-session-manager`: terminating the own session is allowed, another user's is denied.

## ElastiCache for Valkey: no `default` user with `NoPasswordRequired`

`AWS::ElastiCache::User` with `Engine: valkey` and `NoPasswordRequired: true` fails to create, even with
the access string `off -@all`: `No-password-required is not allowed for a user with engine Valkey`.
`cdk synth` does not notice. A Valkey user group does not need a `default` user (a Redis OSS group does),
so leave it out.

## EFS access point: the process keeps its own uid

`os.getuid()` in a Lambda function that mounts an EFS access point still returns the Lambda user (993).
The access point's `PosixUser` applies on the NFS side only: files are owned by that uid.

## EventBridge Scheduler: permission errors skip the retry policy

In `eventbridge-scheduler-basics`, a target role without `lambda:InvokeFunction` sent the event to
the DLQ at once (`ERROR_CODE: AccessDeniedException`, `RETRY_ATTEMPTS: 0`), although the policy
allowed two retries. The retry policy does not give you time to fix a permission; redrive from the
DLQ instead. A one-time `at()` schedule also stays listed as `ENABLED` after it has fired.

## Lambda on Kinesis: `retryAttempts` can be used up in two seconds

In `kinesis-streams-lambda` (partial batch response, bisect, `retryAttempts: 3`) a poison record was
retried and discarded within about 2 seconds: there was no noticeable backoff. A downstream outage
longer than that discards good records too. Use a higher `retryAttempts` with `maxRecordAge` as the
real limit when short outages must be ridden out.

## SQS: a DLQ redrive resets `ApproximateReceiveCount`

After `StartMessageMoveTask`, the message arrived in the source queue with a receive count of 1 and
got the full `maxReceiveCount` again (`sqs-lambda-dlq-redrive`). A poison message redriven before the
fix makes the whole trip to the DLQ again.

## Resource Explorer: `ListResources` is authorized by `resource-explorer-2:Search`

Found while deploy-verifying `aws-environment-report` (ap-northeast-1, October 2026). A Lambda
role with `resource-explorer-2:GetIndex`, `GetDefaultView` and `ListResources` calls
`ListResources` and gets `AccessDeniedException: ... is not authorized to perform:
resource-explorer-2:Search on resource: arn:aws:resource-explorer-2:<region>:<account>:view/...`.
The [API reference](https://docs.aws.amazon.com/resource-explorer/latest/apireference/API_ListResources.html)
lists `resource-explorer-2:Search` as the minimum permission for `ListResources`; the action name
in the policy does not match the API name. Grant `resource-explorer-2:Search` (scoped to the view
ARN if you want). `cdk synth` and IAM unit tests don't catch this; only a real call does.

## Lambda Python base image: no CJK font package, so cairosvg PNGs drop Japanese text

Found in `aws-environment-report` (October 2026). `public.ecr.aws/lambda/python:3.12` (Amazon
Linux 2023) has `dejavu-sans-fonts`, but `dnf list available` has no Noto CJK / IPA font
package. SVG text rendered to PNG with cairosvg then shows Japanese characters as blanks
(no error). Bundle a CJK font file (e.g. Noto Sans JP) into the image if PNG output needs
Japanese; the SVG itself is unaffected because viewers use their own fonts.

## draw.io AWS4: there is no `group_public_subnet` / `group_private_subnet` stencil

Found in `aws-environment-report` (October 2026). draw.io's AWS4 library has no subnet-specific
group icon; its "Public subnet" / "Private subnet" groups are
`shape=mxgraph.aws4.group;grIcon=mxgraph.aws4.group_security_group` (the lock), told apart
only by `strokeColor` / `fillColor`. Every subnet in this repo's `overview.drawio.svg` files uses
that form. An unknown `grIcon` / `resIcon` name gives no error; draw.io just draws no icon.

To check a name before using it, download draw.io's stencil file
(`https://cdn.jsdelivr.net/gh/jgraph/drawio@v24.7.17/src/main/webapp/stencils/aws4.xml`) and
look for `<shape name="...">`: the stencil name is the style name with `_` replaced by a space
(`internet_gateway` → `internet gateway`).

For a static (non-draw.io) rendering of a service that has no example in this repo, the official
[AWS Architecture Icons](https://aws.amazon.com/architecture/icons/) package has plain SVGs
(no `<defs>` or CSS): `Architecture-Service-Icons_*/Arch_*/48/Arch_<Service>_48.svg` (64×64,
colored square + white glyph, the same look as a draw.io `resourceIcon`),
`Resource-Icons_*/Res_*/Res_<Resource>_48.svg` (48×48, colored line icon, the look of a
fixed draw.io shape such as `internet_gateway`), and `Architecture-Group-Icons_*` (40×40
group badges). The zip URL changes with each release; take it from that page.

## GuardDuty sample findings are marked only inside `Service.AdditionalInfo.Value`

Found while deploy-verifying `aws-environment-report` (October 2026). Findings created by
`CreateSampleFindings` (or "Generate sample findings" in the console) have ordinary titles
and severities (e.g. CRITICAL "Potential credential compromise of IAMUser/john_doe"); the
console's `[SAMPLE]` prefix is not in the API. The only marker is `"sample": true` inside
the JSON string `Service.AdditionalInfo.Value`, and `ListFindings` rejects
`service.additionalInfo.sample` as a criterion (`BadRequestException ... findingCriteria has an
invalid value`). Filter after `GetFindings`, or anything that reads findings (reports, LLM
summaries) will present the samples as real incidents. One `CreateSampleFindings` call made
479 findings per Region.

## Security Hub CSPM / Inspector finding fields seen in a real account (October 2026)

- After the 2025 rename to "Security Hub CSPM", CSPM control findings still have
  `ProductName = "Security Hub"`, `CompanyName = "AWS"` and `GeneratorId = "security-control/<ID>"`.
  Findings imported from AWS Config rules have `ProductName = "Config"`.
- Enabling FSBP took ~8 minutes to reach `READY`; FAILED control findings grew from ~12 to ~46
  per Region over the next hour.
- Inspector `resources[].id` names the scanned artifact, not the resource AWS Config records:
  `arn:aws:ecr:<region>:<acct>:repository/<repo>/sha256:<digest>` for an ECR image and
  `arn:aws:lambda:<region>:<acct>:function:<name>:$LATEST` for Lambda. Strip the digest / the
  qualifier to match the Config ARN of the repository / function.

## SNS: a non-JSON body on a `MessageBody` filter goes to the subscription DLQ

Found while deploy-verifying `sns-sqs-fanout-filter` (December 2026). A subscription with
`FilterPolicyScope: MessageBody` does not quietly filter out a message whose body is not JSON.
SNS moves it to the subscription's DLQ (`RedrivePolicy`); subscriptions with an attribute
filter or no filter receive the same message normally. Reproduced with two messages.

- Metrics: `NumberOfNotificationsFilteredOut-InvalidMessageBody` and
  `NumberOfNotificationsRedrivenToDlq` go up, `NumberOfNotificationsFailed` stays at 0. An alarm
  on `NumberOfNotificationsFailed` misses it; alarm on the depth of the subscription DLQ.
- With raw message delivery, the message in the subscription DLQ has only the original body and
  message attributes. Nothing names the subscription, so a DLQ shared by several subscriptions
  cannot tell you which one failed.
- When checking such a queue by hand, every `receive-message` counts toward `maxReceiveCount`,
  even with `--visibility-timeout 0`. Peeking a few times moves the messages to the queue's DLQ.

## DynamoDB: the on-demand cap on a table does not cover its GSIs

`maxReadRequestUnits` / `maxWriteRequestUnits` on a CDK `TableV2` set the cap of the table only.
In `dynamodb-basics` (December 2026), `describe-table` returned `OnDemandThroughput` of 100 / 100
for the table and none for `GSI1`. If the cap is there to limit cost, set one on each index too.
