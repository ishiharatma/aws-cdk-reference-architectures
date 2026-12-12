# Amazon WorkSpaces Personal + AWS Managed Microsoft AD with CDK

Collected while building `workspaces-managed-ad-closed-vpc` (ap-northeast-1, aws-cdk-lib 2.273.0,
November 2026). **That workspace is not deploy-verified yet.** Each entry below says how it was confirmed:
official AWS documentation, a read-only AWS CLI call against the `drillexercises-dev` account, or a local
`cdk synth` / jest run. Entries that only a real deployment can settle are marked *unverified*.

## WorkSpaces Personal only runs in specific AZ IDs — pin subnets with `AvailabilityZoneId`

In ap-northeast-1 WorkSpaces Personal supports **`apne1-az1` and `apne1-az4` only** (other Regions have
their own lists). AZ names map to different physical zones per account, so a subnet pinned by AZ name can
land in an unsupported zone in another account.

- Source: [Availability Zones for WorkSpaces Personal](https://docs.aws.amazon.com/workspaces/latest/adminguide/azs-workspaces.html).
- The L2 `ec2.Subnet` / `PrivateSubnet` take `availabilityZone` (a name) only. Use L1 `CfnSubnet` with
  `availabilityZoneId`, then wrap it with `ec2.Subnet.fromSubnetAttributes({ subnetId, availabilityZone:
  cfnSubnet.attrAvailabilityZone, routeTableId })`. `ec2.Instance` placed in such a subnet gets
  `AvailabilityZone: Fn::GetAtt` (cross-stack import), which synthesizes and validates cleanly.
- `new ec2.Vpc(..., { subnetConfiguration: [], natGateways: 0 })` creates a VPC with no subnets, no IGW and
  no NAT (confirmed in the synthesized template: 0 `AWS::EC2::InternetGateway` / `NatGateway` /
  `VPCGatewayAttachment`).

## Windows Server 2025 bundles exist in Tokyo

`aws workspaces describe-workspace-bundles --owner AMAZON --region ap-northeast-1` (2026-11-16) returned
Windows Server 2025 bundles, e.g. `wsb-jg3rsnz01` *Standard with Windows Server 2025 (Japanese)* (80 + 50 GB),
`wsb-k7k3z20bg` *Performance ... (Japanese)* (80 + 100 GB), `wsb-9st2dbm97` *Power ... (Japanese)*
(175 + 100 GB). Their description reads "Windows Server with TPM with No Streaming Protocol"; the protocol
is chosen when the WorkSpace is created. Announcement: What's New 2026-03 "Amazon WorkSpaces now supports
Microsoft Windows Server 2025".

Workloads that use WSL2 / Docker need nested virtualization, which requires DCV or BYOP and is recommended
on Power or larger ([blog](https://aws.amazon.com/blogs/desktop-and-application-streaming/working-with-nested-virtualization-on-amazon-workspaces/)).

## CloudFormation / CDK coverage gaps

- **aws-cdk-lib 2.273.0 has no `CfnDirectory`** in `aws-workspaces` (only `CfnConnectionAlias`,
  `CfnWorkspace`, `CfnWorkspaceIpGroup`, `CfnWorkspacesPool`), although the CloudFormation reference lists
  `AWS::WorkSpaces::Directory`. That resource's documented properties have no `DirectoryId` input, so it
  could not be used to register an existing Managed AD; registration was done with a custom resource
  (`RegisterWorkspaceDirectory` + `isComplete` until `REGISTERED`, then the `Modify*` calls).
- **`AWS::WorkSpaces::Workspace` `WorkspaceProperties` has no protocol property** (only compute type,
  volume sizes, running mode, auto-stop timeout). The API's `Protocols` takes `PCOIP` or `WSP` (`WSP` = DCV).
  PCoIP-based WorkSpaces Personal reaches end of support on 2027-10-31.
- **cfn-lint F3006 false positive for `AWS::WorkSpaces::WorkspaceIpGroup` in ap-northeast-1.** `cdk
  validate` reported "Resource type ... does not exist in 'ap-northeast-1'", but
  `aws cloudformation describe-type --type RESOURCE --type-name AWS::WorkSpaces::WorkspaceIpGroup
  --region ap-northeast-1` returns `Visibility: PUBLIC`, `DeprecatedStatus: LIVE`. Acknowledge it with
  `cdk.Validations.of(ipGroup).acknowledge({ id: 'CloudFormation-Validate::F3006', reason })` (same pattern as
  [ecs-gateway.md](ecs-gateway.md)).

## IP access control groups

From [IP access control groups for WorkSpaces Personal](https://docs.aws.amazon.com/workspaces/latest/adminguide/amazon-workspaces-ip-access-control-groups.html):

- Up to 30 rules per group, 140 groups per Region per account, 35 groups per directory. IPv4 only.
- Dynamic NAT IPs are not supported; the client's egress must be a fixed IP for the whole session (UDP
  included).
- They control **streaming** only — restart / rebuild / shutdown through the WorkSpaces API work from any IP.
  Restrict those with IAM.
- Do not associate an IP access control group with a directory that uses a VPC endpoint for streaming.
- Associating a group removes the default (allow-all) group from the directory.

## AWS Managed Microsoft AD

- **Simple AD is closed to new customers after 2026-07-30**
  ([Create a Simple AD directory for WorkSpaces Personal](https://docs.aws.amazon.com/workspaces/latest/adminguide/launch-workspace-simple-ad.html)).
  Use Managed AD (or AD Connector to an existing AD).
- **ds-data cannot create OUs, and `CreateUser` has no target OU.** Directory Service Data writes users,
  groups and memberships only, inside the customer's delegated OU; `CreateUser` takes `SAMAccountName`,
  names, email and `OtherAttributes` but no OU, so new users land in the delegated `Users` OU. Operations on
  objects outside the OU return `AccessDeniedException`
  ([API reference](https://docs.aws.amazon.com/directoryservicedata/latest/DirectoryServiceDataAPIReference/API_CreateUser.html)).
  OUs, GPOs and moving users need a domain-joined Windows instance. ds-data must be enabled per directory
  with `ds:EnableDirectoryDataAccess` (no CloudFormation property; an `AwsCustomResource` works).
- The default domain policy cannot be edited; Managed AD pre-creates fine-grained password policies to edit
  and apply to groups. *Unverified*: the pre-created PSO name (`CustomerPSO-01` assumed).
- *Unverified*: the GroupPolicy cmdlets have no `-Credential` parameter, so a bootstrap running as
  LocalSystem through SSM must run its GPO part in a real logon of a domain admin (this workspace uses a
  one-shot scheduled task registered as `<NetBIOS>\Admin`).

## DCV Group Policy templates come from a running WorkSpace

`wsp.admx` / `wsp.adml` are not downloadable; copy them from `C:\Program Files\Amazon\WSP` on a running
Windows WorkSpace into the Central Store (`\\<FQDN>\SYSVOL\<FQDN>\Policies\PolicyDefinitions`)
([docs](https://docs.aws.amazon.com/workspaces/latest/adminguide/group_policy.html)). GPOs for DCV clipboard /
printer / USB settings therefore cannot be fully created before the first WorkSpace exists. Once a Central
Store exists GPMC reads ADMX only from it, so seed it with the OS's `PolicyDefinitions` first.

## Last connection time

`DescribeWorkspacesConnectionStatus` returns `LastKnownUserConnectionTimestamp` per WorkSpace and accepts
up to 25 WorkSpace IDs per call; neither it nor `DescribeWorkspaces` supports resource-level IAM
permissions (`Resource: *`).

## Tokyo pricing (AWS price list, 2026-11)

| Item | Price |
| --- | --- |
| WorkSpaces Standard (Windows, license included, 80 + 50 GB) | AlwaysOn $47/month; AutoStop $14/month + $0.40/hour |
| WorkSpaces Performance (80 + 100 GB) | AlwaysOn $65; AutoStop $19 + $0.61/hour |
| WorkSpaces Power (175 + 100 GB) | AlwaysOn $118; AutoStop $26 + $0.89/hour |
| Managed AD Standard | $0.073 per domain controller hour (2 DCs = $0.146/hour) |
| Simple AD small / AD Connector small | $0.08/hour (free while used with WorkSpaces) |
| Interface VPC endpoint | $0.014 per AZ hour |
| t3.medium Windows | $0.0728/hour |

The WorkSpaces monthly fee is prorated in the first month only (WorkSpaces FAQ). The public offer file
`https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonWorkSpaces/current/ap-northeast-1/index.csv`
needs no credentials, which helps when the AWS MCP credentials have expired.

## CDK testing: jest does not read `cdk.json` feature flags

`new cdk.App()` in a jest test does not load the `context` of `cdk.json`, so feature flags such as
`@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy` are off in tests while on in `cdk synth`. An access-log
bucket with `objectOwnership: BUCKET_OWNER_ENFORCED` then failed **only in jest** with
`«MustBeObjectownershipAccesscontrol» objectOwnership must be set to "ObjectWriter" when accessControl is
"LogDeliveryWrite"`. Fix: `new cdk.App({ context: cdkJson.context })` (import `cdk.json`; the workspaces'
`jest.config.js` already maps `^cdk\.json$`), so tests synthesize the same template as the CLI.

## WSL2 on an EC2 Windows Server instance, driven by SSM (deploy-verified 2026-12-12)

Verified with the `aptVerification` stack (Windows Server 2025 on m8i.large, ap-northeast-1, WSL 3.0.5,
Ubuntu 24.04.5). Everything below was observed on the real instance.

- **Nested virtualization is a launch-template setting.** `AWS::EC2::LaunchTemplate`
  `CpuOptions.NestedVirtualization: enabled` works (not in the CDK L2; `addPropertyOverride`).
  `AWS::EC2::Instance` has no such property, so launch the instance from the template (`CfnInstance`
  with `LaunchTemplate`). After enabling `Microsoft-Windows-Subsystem-Linux` and `VirtualMachinePlatform`
  and one reboot, `Win32_ComputerSystem.HypervisorPresent` was `True` and the distro ran as `VERSION 2`.
- **WSL refuses LocalSystem.** SSM Run Command runs as LocalSystem; `wsl --install -d ...` and
  `wsl -d ...` fail with `WSL_E_LOCAL_SYSTEM_NOT_SUPPORTED`. Running wsl.exe from a scheduled task as
  a local user works.
- **That local user must be able to log on as a batch job.** A task registered with `-User/-Password`
  for a member of `Users` only never starts: `LastTaskResult` stays `267011`
  (SCHED_S_TASK_HAS_NOT_RUN) and no error is raised. Windows Server grants "Log on as a batch job" to
  Administrators, not Users; adding the user to Administrators fixed it.
- **The inbox wsl.exe of Windows Server 2025 is a stub.** As LocalSystem, `wsl --install
  --no-distribution --web-download` and `wsl --update --web-download` only print "The Windows Subsystem
  for Linux is not installed" (exit 1). Installing the MSI from the latest GitHub release
  (`https://api.github.com/repos/microsoft/WSL/releases/latest`, asset `*.x64.msi`) with
  `msiexec /i ... /qn /norestart` works; afterwards the per-user `wsl --install -d Ubuntu-24.04
  --web-download --no-launch` downloads and registers the distro.
- **SSM `exit 3010` reboot-and-rerun works for this flow**: the feature step exits 3010, SSM reboots
  and re-runs the whole script, which must be idempotent.
- **Windows PowerShell 5.1 + `$ErrorActionPreference = 'Stop'` + `2>&1` on a native command** turns
  any stderr line into a terminating error. Switch to `Continue` around wsl.exe calls.
- **WSL2 traffic leaves through the Windows NIC**, so an S3 bucket policy with `aws:SourceVpce` (the
  VPC's S3 gateway endpoint) allowed anonymous apt reads from inside WSL2.
- **`aws:runShellScript` on Ubuntu runs `/bin/sh` (dash)**: `set -o pipefail` fails with
  `Illegal option -o pipefail`. Use `set -eu` there and put bash-only code in a separate script.

## Redeploys replace instances whose AMI comes from a "latest" SSM parameter (deploy-verified 2026-12-12)

`MachineImage.latestWindows(...)`, `latestAmazonLinux2023(...)` and `fromSsmParameter(...)` without
`cachedInContext` resolve the AMI on **every deploy** (CloudFormation SSM parameter type). About eight
hours after the first deploy, an unrelated redeploy replaced both the Windows instance (new launch
template version → `CfnInstance` replacement) and the NAT instance, losing WSL installed on Windows.
When a later redeploy must not replace instances (here: removing the NAT route to close a subnet), use
`MachineImage.fromSsmParameter(name, { os, cachedInContext: true })`: the AMI is looked up once at synth
time and stored in `cdk.context.json`. Unit tests then need the lookup keys in the app context
(`ssm:account=<acct>:parameterName=<name>:region=<region>`), because the `dummy-value-for-...`
placeholder fails synth-time `AWS::EC2::Image.Id` validation.

## Ubuntu phased updates also apply behind a private mirror

After `apt-get full-upgrade` from the aptly mirror, WSL still listed `tmux` as upgradable: the mirror had
3.4-1ubuntu0.3, but apt reported `The following upgrades have been deferred due to phasing`. This is
apt's phased-update logic on the client, not a missing package. `APT::Get::Always-Include-Phased-Updates
"true";` takes such updates immediately.

## EventBridge Scheduler → `ec2:RunInstances` with a launch template (deploy-verified 2026-12-12)

The apt mirror's schedule (universal target `arn:aws:scheduler:::aws-sdk:ec2:runInstances`, input
`LaunchTemplate {LaunchTemplateId, Version: "$Latest"}`, `SubnetId`, one-time Spot in the template, AMI from
`resolve:ssm:` at launch) launched the sync instance and the sync ended `SUCCEEDED`. The target role's
statements were enough as written: `ec2:RunInstances` on the launch template / subnet / security group /
`instance|volume|network-interface|spot-instances-request/*` / `image/*`, `ec2:CreateTags` with
`ec2:CreateAction = RunInstances`, `ssm:GetParameters` on the public Canonical parameter, `iam:PassRole`
(`iam:PassedToService = ec2.amazonaws.com`) and `iam:CreateServiceLinkedRole` for Spot. CloudTrail recorded
`RunInstances` from the assumed target role with User-Agent `AmazonEventBridgeScheduler ...`.

To test a weekly schedule without waiting, set the schedule expression to a one-time `at(YYYY-MM-DDThh:mm:ss)`
(in the schedule's time zone) a few minutes ahead and redeploy; it fired within 20 seconds of the set time.
