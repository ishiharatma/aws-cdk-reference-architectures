# EC2-SSM-SESSION-MANAGER

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-EC2%20%7C%20Systems%20Manager%20%7C%20VPC%20Endpoints%20%7C%20CloudWatch%20Logs%20%7C%20KMS-purple?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#observed-results).

## Introduction

An EC2 instance that you can log in to **without SSH, without a key pair, without a public IP, without a bastion and without any inbound security group rule**. The only way in is AWS Systems Manager Session Manager, reached through VPC endpoints from a VPC that has no route to the internet.

You will learn:

- Why Session Manager needs exactly the `ssm`, `ssmmessages` and `ec2messages` endpoints (and when you also need `logs`, `kms` and S3)
- How to harden the instance: IMDSv2 only, encrypted gp3 root volume, minimal instance role
- How to record every session to an encrypted CloudWatch Logs group with the `SSM-SessionManagerRunShell` preferences document
- How to give operators a least-privilege policy for shell and port-forwarding sessions
- How Session Manager compares with a bastion host and with EC2 Instance Connect Endpoint

## Architecture Overview

![Architecture](./overview.png)

```
  Operator (AWS CLI + Session Manager plugin / console)
      │  HTTPS (IAM auth, ssm:StartSession)
      ▼
  AWS Systems Manager (regional service)
      ▲
      │  HTTPS 443 via interface endpoints (private DNS)
┌─────┼──────────────────────────── VPC 10.30.0.0/24 (no IGW, no NAT) ────────┐
│     │                                                                       │
│  ┌──┴──────────────────────────── Isolated subnet /28 ───────────────────┐  │
│  │                                                                       │  │
│  │  Interface endpoints (SG: 443 from instance SG only)                  │  │
│  │   com.amazonaws.<region>.ssm / ssmmessages / ec2messages              │  │
│  │   com.amazonaws.<region>.logs  (session log streaming)                │  │
│  │   com.amazonaws.<region>.kms   (session data encryption, optional)    │  │
│  │        ▲                                                              │  │
│  │        │ 443                                                          │  │
│  │  ┌─────┴──────────────────────────────┐                               │  │
│  │  │ EC2 t4g.nano  Amazon Linux 2023 arm │  SG: no inbound, 443 out     │  │
│  │  │ IMDSv2 required, no key pair,       │                               │  │
│  │  │ no public IP, gp3 encrypted root    │──► S3 gateway endpoint        │  │
│  │  │ Role: AmazonSSMManagedInstanceCore  │    (agent updates, patching)  │  │
│  │  └────────────────────────────────────┘                               │  │
│  └───────────────────────────────────────────────────────────────────────┘  │
│  VPC Flow Logs ──► CloudWatch Logs (KMS)                                    │
└─────────────────────────────────────────────────────────────────────────────┘

  SSM-SessionManagerRunShell (preferences) ──► /ssm/session-manager/<project>-<env>
                                                (CloudWatch Logs, KMS CMK, idle timeout)
```

## Main Components

| Component | What it does |
|---|---|
| VPC (isolated subnets only) | No internet gateway, no NAT gateway. VPC Flow Logs to an encrypted log group. |
| Interface endpoints `ssm`, `ssmmessages`, `ec2messages` | The three endpoints SSM Agent needs to register and to open the session channel. |
| Interface endpoint `logs` | SSM Agent streams the session output to CloudWatch Logs from inside the instance. |
| Interface endpoint `kms` (when `encryptSessionData`) | SSM Agent decrypts the session data key. |
| S3 gateway endpoint | Free. Lets the agent reach the regional S3 buckets it uses (agent updates, patching, Run Command output). |
| EC2 instance | AL2023 arm64 on `t4g.nano`, IMDSv2 required, encrypted gp3 root volume, no key pair, `AssociatePublicIpAddress: false`. |
| Instance role | `AmazonSSMManagedInstanceCore` as the only managed policy, plus an inline policy scoped to the session log group (and `kms:Decrypt` on the key). |
| KMS customer managed key | Encrypts the session log group, the flow log group and (optionally) the session data stream. Rotation on. |
| `SSM-SessionManagerRunShell` document | Session Manager preferences: CloudWatch streaming with encryption check, KMS key, idle timeout, max duration, shell profile. |
| Operator managed policy | `ssm:StartSession` on this instance only, with the shell and port-forwarding documents, plus terminate/resume of the caller's own sessions. Not attached to anyone. |

## Design Decisions

### Why no inbound rule at all

SSM Agent opens an **outbound** HTTPS connection to the Systems Manager endpoints and keeps it open; your shell travels back over that channel. Nothing ever connects *to* the instance, so the security group has no ingress rule — not even from the VPC. The endpoint security group accepts 443 only from the instance security group.

### Why these endpoints and not a NAT gateway

`ssm` (registration, commands), `ssmmessages` (the session data channel) and `ec2messages` (agent messaging) are the minimum for Session Manager in a VPC without internet access. Logging sessions to CloudWatch Logs adds `logs`, because the agent itself writes the log stream; encrypting the session data with KMS adds `kms`. A NAT gateway would also work, but it opens the instance to the whole internet and costs more than the endpoints in a small, single-AZ setup.

### Why 443 egress to 0.0.0.0/0 is still "closed"

The S3 gateway endpoint is reached through a managed prefix list whose ID can only be resolved by a context lookup. Instead, the instance security group allows HTTPS out to `0.0.0.0/0`: the isolated subnet's route table has no default route, so the only destinations that actually answer are the interface endpoints and the S3 gateway endpoint. If you add a NAT gateway later, tighten this rule.

### Why `AmazonSSMManagedInstanceCore` (and a little more)

It is the AWS-maintained minimum for SSM Agent and is updated by AWS when the agent needs new actions. It does **not** contain CloudWatch Logs permissions, so session logging needs `logs:CreateLogStream`, `logs:PutLogEvents` and `logs:DescribeLogStreams` on the session log group, and `logs:DescribeLogGroups` (no resource-level support) for the encryption check that `cloudWatchEncryptionEnabled: true` makes the agent perform. Without them the session still starts but nothing is logged.

### Why the preferences document is a parameter

Session Manager reads its preferences from one document per account and Region, named exactly `SSM-SessionManagerRunShell`. If someone already saved preferences in the console, that document exists and CloudFormation cannot create it again. Set `session.createPreferencesDocument: false` in that case and update the existing document instead (see below).

### Hardening the instance

- `requireImdsv2: true` — CDK applies it through a launch template (`MetadataOptions.HttpTokens: required`).
- `associatePublicIpAddress: false` — CDK then writes an explicit primary network interface (`NetworkInterfaces[0].AssociatePublicIpAddress: false`).
- No `keyName`: with Session Manager there is no SSH key to lose or rotate.
- Encrypted gp3 root volume, deleted with the instance.
- `ssmSessionPermissions: false` because the role is passed in; CDK would otherwise add the same managed policy.

### Operator permissions

`ssm:StartSession` is limited to this instance and to two documents: `SSM-SessionManagerRunShell` (shell) and `AWS-StartPortForwardingSession`. The condition `ssm:SessionDocumentAccessCheck` makes Session Manager check that the caller may use the document they ask for. `TerminateSession`/`ResumeSession` are limited to your own sessions with a condition on the tag `aws:ssmmessages:session-id`, which Session Manager sets to the `aws:userid` of the caller. Matching the session ARN with `session/${aws:userid}-*` does not work for IAM roles: the session ID starts with the role session name, while `aws:userid` is `<role ID>:<session name>`.

## Comparison: Bastion vs Session Manager vs EC2 Instance Connect Endpoint

| | Bastion host | Session Manager (this pattern) | EC2 Instance Connect Endpoint |
|---|---|---|---|
| Inbound rule on the target | SSH from the bastion | **None** | SSH from the endpoint SG |
| Public IP / internet path | Bastion has a public IP | None | None |
| SSH keys | Required (bastion and target) | Not needed | Your own key, or a short-lived key pushed by EC2 Instance Connect |
| Agent on the instance | No | SSM Agent (preinstalled on AL2023) | sshd; the key-push flow uses the `ec2-instance-connect` package (preinstalled on AL2023) |
| Authentication | SSH keys (+ IAM if you add it) | IAM | IAM |
| Session logging | Build it yourself | Built in (CloudWatch Logs / S3), plus CloudTrail for `StartSession` | CloudTrail for the connection; no command log |
| Port forwarding | SSH tunnel | `AWS-StartPortForwardingSession` / remote host variant | `aws ec2-instance-connect open-tunnel` |
| Windows RDP | Via the bastion | Port forwarding to 3389 | Yes (RDP over the tunnel) |
| Running cost | Bastion instance + EIP | Interface endpoints (or a NAT gateway) | No charge for the endpoint |

Rule of thumb: use Session Manager when you need **audited shell access with zero inbound rules**; use EC2 Instance Connect Endpoint when you need plain SSH/RDP compatibility (tools that speak SSH) without endpoint charges; keep a bastion only for legacy tooling.

## Parameters

`parameters/dev-params.ts`:

| Parameter | Default | Description |
|---|---|---|
| `vpcCidr` | `10.30.0.0/24` | VPC CIDR (isolated `/28` subnets) |
| `maxAzs` | `1` | AZs for subnets and interface endpoints (endpoints are billed per AZ) |
| `instanceType` | `t4g.nano` | Must be Graviton (arm64); validated at synth |
| `rootVolumeSizeGiB` | `8` | Encrypted gp3 root volume |
| `detailedMonitoring` | `false` | 1-minute CloudWatch metrics |
| `disableApiTermination` | `false` | Termination protection (turn on for production) |
| `session.createPreferencesDocument` | `true` | Set `false` if `SSM-SessionManagerRunShell` already exists |
| `session.idleSessionTimeoutMinutes` | `20` | 1-60, validated at synth |
| `session.maxSessionDurationMinutes` | `60` | 1-1440, validated at synth |
| `session.logRetentionDays` | `90` | Session log retention |
| `session.encryptSessionData` | `true` | KMS encryption of the session stream (adds the `kms` endpoint) |
| `session.linuxShellProfile` | `cd ~ && exec bash` | Commands run at the start of each Linux session |

## Deploy and Test

```bash
cd infrastructure/workspaces/ec2-ssm-session-manager
npm run test                 # unit, snapshot, cdk-nag
PROJECT=example ENV=dev npm run synth
PROJECT=example ENV=dev npm run stage:deploy:all   # needs a profile named example-dev
```

The [Session Manager plugin for the AWS CLI](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) must be installed on your PC. Attach the `OperatorPolicyArn` output to your user/role, then:

```bash
# Shell session (logged to /ssm/session-manager/example-dev)
aws ssm start-session --target <InstanceId>

# Port forwarding: localhost:8080 -> instance:80
aws ssm start-session --target <InstanceId> \
  --document-name AWS-StartPortForwardingSession \
  --parameters portNumber=80,localPortNumber=8080
```

Checks after deploy:

- The instance appears as **Online** in Fleet Manager within a few minutes.
- `aws ec2 describe-security-groups` shows no inbound rule on `example-dev-ssm-instance-sg`.
- After you exit a session, its output is in the log group (one stream per session).
- An idle session ends after 20 minutes.

To use port forwarding to another host (for example an RDS endpoint) through the instance, add `arn:aws:ssm:<region>::document/AWS-StartPortForwardingSessionToRemoteHost` to the operator policy.

### When `SSM-SessionManagerRunShell` already exists

Deploy with `session.createPreferencesDocument: false`, then point the existing preferences at the new log group in the console (Session Manager → Preferences → Edit), or with `aws ssm update-document --name SSM-SessionManagerRunShell --content file://prefs.json --document-version '$LATEST'`.

## Observed results

| Test | Result |
| --- | --- |
| Instance after the deployment | `Online` in Systems Manager less than a minute after launch; no public IP, no key pair, IMDSv2 required, 0 inbound rules |
| Shell session | Runs as `ssm-user`, `This session is encrypted using AWS KMS`; the internet is not reachable |
| Port forwarding to port 80 with only the operator policy | Works, without an inbound rule |
| Operator policy: other document, Run Command | Both `AccessDeniedException` |
| Operator policy: end a session | The own session can be ended, a session of another user cannot |
| Session log | One stream per shell session, JSON events with the caller ARN and the output |
| Idle session | Ended after 20 min 12 s with `Your session timed out due to inactivity` |
| Deployment | About 4 minutes |

- **Port forwarding sessions are not logged**: only the shell sessions had a log stream.
- **Not tested**: `createPreferencesDocument: false`, `ResumeSession`, the maximum session duration, and an IAM user as the operator.

## Cost Estimate

Rough monthly estimate for ap-northeast-1 (on-demand, 1 AZ, light use). **This is an estimate**; check the AWS Pricing Calculator.

| Item | Approx. USD / month |
|---|---|
| Interface endpoints × 5 (ssm, ssmmessages, ec2messages, logs, kms), 1 AZ | ~51 (≈ 0.014/h each) + data processing |
| EC2 t4g.nano | ~3.9 |
| EBS gp3 8 GiB | ~0.8 |
| KMS customer managed key | 1 + requests |
| CloudWatch Logs (sessions, flow logs) | usage-based, small |
| S3 gateway endpoint, Session Manager itself | 0 |
| **Total** | **~57 + usage** |

The endpoints dominate the cost and are shared by every instance in the VPC, so the per-instance cost falls quickly as you add instances. Setting `encryptSessionData: false` drops the `kms` endpoint (~10/month).

## Cleanup

```bash
PROJECT=example ENV=dev npm run stage:destroy:all
```

The KMS key is scheduled for deletion (default waiting period) and the log groups are deleted with the stack. If you deployed the preferences document, deleting the stack also deletes `SSM-SessionManagerRunShell`, so Session Manager falls back to its default preferences (no logging).

## References

- [AWS Systems Manager Session Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager.html)
- [Improve the security of EC2 instances by using VPC endpoints for Systems Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-create-vpc.html)
- [Logging session activity](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-logging.html)
- [Session document schema](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-schema.html)
- [Starting a session (port forwarding)](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-sessions-start.html)
- [Connect using EC2 Instance Connect Endpoint](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/connect-using-eice.html)
- [Configure the instance metadata options (IMDSv2)](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-options.html)
