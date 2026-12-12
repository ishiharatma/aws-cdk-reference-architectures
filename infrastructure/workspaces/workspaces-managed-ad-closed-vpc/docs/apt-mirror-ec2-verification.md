*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./apt-mirror-ec2-verification.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./apt-mirror-ec2-verification.md)

# Checking the apt mirror on EC2 (WSL2 on Windows Server, and Ubuntu)

An optional stack that checks the apt mirror (`aptMirror`) from a closed network without creating Managed AD or WorkSpaces. `aptVerification.enabled: true` creates the `<project>-<env>-ws-apt-verify` stack (default `false`: not created).

## Architecture

```text
Verification VPC (10.255.254.0/24, not connected to the closed VPC)
├─ public subnet /28  : NAT instance (t4g.micro, Amazon Linux 2023)
└─ private subnet /26 (0.0.0.0/0 to the NAT instance only while egressEnabled is true)
    ├─ Windows Server 2025 (m8i.large, nested virtualization enabled) + Ubuntu 24.04 on WSL2
    ├─ Ubuntu 24.04 (t3.micro, amd64)
    ├─ S3 gateway endpoint → apt mirror bucket
    └─ SSM interface endpoints (ssm / ssmmessages / ec2messages)
```

| Parameter | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Create the stack. Requires `aptMirror.enabled: true` |
| `vpcCidr` | `10.255.254.0/24` | Verification VPC |
| `egressEnabled` | `true` | Default route from the private subnet to the NAT instance |
| `natInstanceType` | `t4g.micro` | NAT instance. `t4g.nano` is rejected (see below) |
| `windowsInstanceType` | `m8i.large` | Families without nested virtualization are rejected |
| `linuxInstanceType` | `t3.micro` | x86, because the mirror publishes amd64 only |
| `windowsVolumeSizeGiB` | `60` | Windows root volume |

### Design points

- **Getting to the closed state**: the WSL package and the Ubuntu distribution come from the internet, so they are installed through the NAT instance first. A redeploy with `egressEnabled: false` then removes the default route. The private subnet is left with the local route and the S3 gateway endpoint, the same as the closed VPC.
- **Bucket policy**: the mirror's `aws:SourceVpce` condition lists two endpoints, the closed VPC's and the verification VPC's. Without the verification stack it stays a single value.
- **Nested virtualization**: WSL2 runs Hyper-V inside Windows. Since February 2026, nested virtualization works on virtual (non-metal) instances such as M8i / C8i / R8i. `AWS::EC2::Instance` has no property for it, so the launch template sets `CpuOptions.NestedVirtualization: enabled`.
- **Pinned AMIs**: the AMIs are resolved once at synth time and kept in `cdk.context.json` (git-ignored) with `cachedInContext`. If the latest AMI is resolved on every deploy, a redeploy after a new AMI is published replaces the instances. A Windows instance replaced by the route-removal redeploy comes back without WSL and with no route to reinstall it. This happened during the verification: the Windows and NAT instances were replaced.
- **SSM documents**: the steps are three Command documents.

| Document | Target | What it does |
| --- | --- | --- |
| `<project>-<env>-apt-verify-wsl-setup` | Windows | Enables the Windows features and reboots, installs the WSL MSI, installs Ubuntu-24.04 |
| `<project>-<env>-apt-verify-wsl` | Windows | Runs `verify-apt.sh` inside WSL |
| `<project>-<env>-apt-verify-ubuntu` | Ubuntu | Runs `verify-apt.sh` |

`verify-apt.sh` switches apt to the mirror with [configure-internal-apt.sh](../src/wsl/configure-internal-apt.sh). It then checks the following in order and prints a summary:

1. `archive.ubuntu.com` is not reachable
2. the mirror's `InRelease` can be fetched
3. `apt-get update` and `full-upgrade` succeed
4. `jq` installs from the mirror
5. `nginx`, which is not mirrored, has no candidate

## Steps

```bash
export PROJECT=myproject ENV=dev
P="--profile ${PROJECT}-${ENV}"

# 1. Edit parameters/dev-params.ts
#    aptMirror:       { ...referenceAptMirror, enabled: true }
#    aptVerification: { ...referenceAptVerification, enabled: true }   # keep egressEnabled: true

# 2. Deploy only Network, the verification stack and the mirror (no Managed AD, no WorkSpaces)
npx cdk deploy "WorkspacesManagedAdClosedVpc${ENV^}/Network" \
  "WorkspacesManagedAdClosedVpc${ENV^}/AptVerification" \
  "WorkspacesManagedAdClosedVpc${ENV^}/AptMirror" \
  --require-approval never -c project=$PROJECT -c env=$ENV $P

# 3. Sync the mirror (ManualSyncCommand output; about 2 minutes, the instance terminates itself)
aws ec2 run-instances --launch-template LaunchTemplateId=lt-xxxx,Version='$Latest' --subnet-id subnet-xxxx $P
aws s3 ls s3://<LogBucketName>/sync-logs/ $P      # done when *-SUCCEEDED.log appears

# 4. Install WSL (through the NAT instance; one reboot, about 10 minutes)
aws ssm send-command --instance-ids <WindowsInstanceId> \
  --document-name ${PROJECT}-${ENV}-apt-verify-wsl-setup $P

# 5. Set egressEnabled: false in dev-params.ts and redeploy the verification stack only
npx cdk deploy "WorkspacesManagedAdClosedVpc${ENV^}/AptVerification" --exclusively \
  --require-approval never -c project=$PROJECT -c env=$ENV $P

# 6. Check from the closed network
URL=<RepositoryUrl>
aws ssm send-command --instance-ids <WindowsInstanceId> \
  --document-name ${PROJECT}-${ENV}-apt-verify-wsl --parameters RepositoryUrl=$URL $P
aws ssm send-command --instance-ids <UbuntuInstanceId> \
  --document-name ${PROJECT}-${ENV}-apt-verify-ubuntu --parameters RepositoryUrl=$URL $P
aws ssm get-command-invocation --command-id <CommandId> --instance-id <InstanceId> \
  --query StandardOutputContent --output text $P

# 7. Clean up
npx cdk destroy "WorkspacesManagedAdClosedVpc${ENV^}/AptMirror" \
  "WorkspacesManagedAdClosedVpc${ENV^}/AptVerification" \
  "WorkspacesManagedAdClosedVpc${ENV^}/Network" --force -c project=$PROJECT -c env=$ENV $P
```

After `cdk destroy`, the log groups created by the custom resource Lambda functions (`/aws/lambda/<project>-<env>-ws-apt-Custom*` and `/aws/lambda/<project>-<env>-ws-net-Custom*`) remain. Delete them if you do not need them.

## Results (2026-12-12, ap-northeast-1)

The mirror was synced with the reference values: `noble`, amd64, `main` and `universe`, priorities required / important / standard, and 8 entries in `packages` including `ubuntu-wsl`.

| Item | Result |
| --- | --- |
| Sync | About 2 minutes (Spot t3.medium), 592 objects, 311.5 MB |
| Launch by Scheduler | Run with a one-time `at(...)` expression. CloudTrail shows `RunInstances` called by the Scheduler target role (User-Agent `AmazonEventBridgeScheduler`), launching a Spot instance. From key generation to publishing took about 2 minutes and ended `SUCCEEDED`; the instance terminated itself (`User initiated`) |
| NAT instance (t4g.micro) | iptables active, `MASQUERADE` and `ip_forward=1` set, 123 of 916 MiB memory used |
| WSL setup | Features enabled → reboot → WSL 3.0.5 → Ubuntu 24.04.5 running as `VERSION 2` (`HypervisorPresent: True`) |
| Private subnet after the route was removed | Only `10.255.254.0/24 local` and the S3 prefix list → `vpce-...` |

Output of `verify-apt.sh` with `egressEnabled: false`:

| Item | WSL2 (Windows Server 2025) | EC2 (Ubuntu 24.04) |
| --- | --- | --- |
| Kernel | 6.18.58.1-microsoft-standard-WSL2 | 7.0.0-1021-aws |
| `archive.ubuntu.com` | Unreachable | Unreachable |
| Mirror `InRelease` | HTTP 200 | HTTP 200 |
| `apt-get update` | Succeeded | Succeeded |
| Upgradable packages (before → after) | 137 → 1 | 3 → 0 |
| `full-upgrade` | Succeeded | Succeeded |
| `jq` install | Succeeded (1.7.1-3ubuntu0.24.04.3, from the mirror) | Succeeded (same) |
| `nginx` candidate | None | None |
| Installed packages not in the mirror | 70 | 233 |

WSL2 traffic also leaves through the Windows NIC, so it matched the S3 gateway endpoint in `aws:SourceVpce` and the anonymous read was allowed.

### Findings

- **The one package left in WSL**: it was `tmux`. The mirror has the newer version (3.4-1ubuntu0.3), but Ubuntu's phased updates held it back on this machine (`deferred due to phasing`). This is not a gap in the mirror. To apply such updates right away in a closed environment, add `APT::Get::Always-Include-Phased-Updates "true";` to the apt configuration.
- **Packages not in the mirror**: the filter is meant for WSL. On WSL, 70 packages such as `snapd`, `unattended-upgrades`, `landscape-client` and `wsl-pro-service` are not mirrored and are not updated. On the Ubuntu EC2 instance, 233 packages are not mirrored, including `openssh-server`, `linux-aws` (the kernel), `cloud-init`, `snapd`, `chrony` and `grub-*`. To run Ubuntu on EC2 from this mirror, add them to `packages`.
- **WSL does not run as LocalSystem**: SSM Run Command runs as LocalSystem, and WSL refuses it with `WSL_E_LOCAL_SYSTEM_NOT_SUPPORTED`. The WSL steps therefore run in a scheduled task as the local user `wslverify` ([wsl-common.ps1](../src/verification/wsl-common.ps1)). Its password is random, reset on every call, and never stored. The user is a member of Administrators, because a task with a stored password needs "Log on as a batch job", which Windows Server does not grant to Users by default. Without that right the task never starts and stays at `267011`.
- **wsl.exe on Windows Server 2025**: the inbox wsl.exe is a launcher stub. Run as LocalSystem, `wsl --install` and `--update` only report that WSL is not installed. The setup downloads the WSL MSI from the latest GitHub release and installs it with `msiexec /qn`.
- **NAT instance size**: on `t4g.nano` (0.5 GiB), the boot-time `dnf install iptables-services` on Amazon Linux 2023 can be OOM-killed. The instance then passes every health check and forwards nothing. `t4g.micro` worked.

## Cost (ap-northeast-1, only while verifying)

| Item | Price | Notes |
| --- | --- | --- |
| Windows Server m8i.large | $0.2287 / hour (license included) | About half of the cost |
| 3 SSM interface endpoints × 1 AZ | $0.014 / hour × 3 | |
| NAT instance t4g.micro + public IPv4 | $0.0108 + $0.005 / hour | |
| Ubuntu t3.micro | $0.0136 / hour | |
| Network stack endpoints, 5 services × 2 AZs | $0.014 / hour × 10 | The mirror stack references the Network stack's S3 gateway endpoint |

About $0.44 per hour in total (December 2026 price list). Finish within a few hours and delete everything.
