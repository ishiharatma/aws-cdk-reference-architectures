*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

# VPC with a Regional NAT Gateway: private subnets only, one gateway for every AZ - AWS CDK Reference Architecture

![Level 200](https://img.shields.io/badge/Level-200-blue)
![AWS CDK](https://img.shields.io/badge/AWS%20CDK-2.276-blue)
![Amazon VPC](https://img.shields.io/badge/Amazon%20VPC-Regional%20NAT%20Gateway-8C4FFF)

A zonal NAT gateway lives in one public subnet of one AZ, so a highly available VPC needs a public subnet and a NAT gateway in every AZ, plus a route table per AZ. A **Regional NAT Gateway** is created at the VPC level instead: it needs no public subnet, spans the AZs where you have workloads, and every private subnet routes `0.0.0.0/0` to the same gateway ID.

Since aws-cdk-lib v2.272.0 the L2 `Vpc` creates one with `natGatewayProvider: ec2.NatProvider.regionalGateway()`. This workspace builds a VPC with **private subnets only** and a Regional NAT Gateway, and shows the two ways to give it Elastic IPs (AWS-managed, or your own EIPs per AZ with `availabilityZoneAddresses`) together with the traps of the L2 integration, including one the template does not reveal: **`eip` / `allocationId` has no effect on a regional gateway**.

> **Deploy-verified** in ap-northeast-1 on 2026-12-29 with aws-cdk-lib 2.276.0. See [Observed results](#-observed-results).

![Architecture](./overview.drawio.svg)

## 📑 Table of Contents

- [Architecture Overview](#️-architecture-overview)
- [Design Decisions and Best Practices](#-design-decisions-and-best-practices)
- [Well-Architected Alignment](#️-well-architected-alignment)
- [Cost](#-cost)
- [Security Considerations](#-security-considerations)
- [Prerequisites](#-prerequisites)
- [Deployment](#-deployment)
- [Observed Results](#-observed-results)
- [Testing Strategy](#-testing-strategy)
- [Customization](#️-customization)
- [Troubleshooting and Limits](#-troubleshooting-and-limits)
- [Cleanup](#-cleanup)
- [References](#-references)

## 🏗️ Architecture Overview

### Key Components

| Component | Configuration | Why |
| --- | --- | --- |
| VPC | `10.96.0.0/16`, AZs `ap-northeast-1a/c/d` written out, one `/22` `PRIVATE_WITH_EGRESS` subnet per AZ | No public subnet is needed. The AZ names are explicit so `availabilityZoneAddresses` can be checked at synth time |
| Internet gateway | Created and attached by `ec2.Vpc` (default `createInternetGateway: true`) | A public regional NAT gateway sends traffic out through the VPC's internet gateway |
| Regional NAT Gateway | `AWS::EC2::NatGateway` with `AvailabilityMode: regional`, `ConnectivityType: public`, no `SubnetId` | One gateway ID for every AZ |
| Routes | One route table per private subnet, each with `0.0.0.0/0` → the same NAT gateway | Created by `ec2.Vpc` |
| Elastic IPs | `nat.eipMode`: `auto` (none in the stack), `perAzEips` (`eipsPerAz` × AZs) | See [design decision 3](#3-two-ways-to-give-it-addresses-eip-is-not-one-of-them) |
| Drain | `maxDrainDuration` 120 s (dev) | How long a released address keeps existing connections |
| Flow logs | REJECT traffic to CloudWatch Logs, 7-day retention | Same baseline as the other VPC workspaces |

### Stack

One stack, `<project>-<env>-vpc-regional-nat`, in `lib/stacks/vpc-regional-nat-gateway-stack.ts`. Outputs: `VpcId`, `RegionalNatGatewayId`, `PrivateSubnetIds`, and `NatPublicIps` when the stack owns the EIPs.

## 🎯 Design Decisions and Best Practices

### 1. Private subnets only, but keep the internet gateway

```typescript
const vpc = new ec2.Vpc(this, 'Vpc', {
  ipAddresses: ec2.IpAddresses.cidr('10.96.0.0/16'),
  availabilityZones: ['ap-northeast-1a', 'ap-northeast-1c', 'ap-northeast-1d'],
  subnetConfiguration: [
    { name: 'Private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
  ],
  natGatewayProvider: ec2.NatProvider.regionalGateway({ maxDrainDuration: cdk.Duration.seconds(120) }),
});
```

- No `PUBLIC` subnet is defined. `ec2.Vpc` passes no subnets to a regional provider (`natSubnets: []`), and the gateway is created on the VPC.
- **Do not set `createInternetGateway: false`.** `ec2.Vpc` creates NAT gateways only inside the branch that creates the internet gateway. With `false` the synth succeeds, no NAT gateway is created, and the private subnets get no default route. The stack throws if the provider reports no gateway, and a unit test pins this CDK behaviour.
- If you later add public subnets (for an ALB, say), they are not used by the regional gateway.

### 2. `natGateways` is ignored, and 0 is an error

With a regional provider `ec2.Vpc` always creates one gateway: `natGateways: 3` still gives one `AWS::EC2::NatGateway`. A value below 1, or an unresolved token, is **rejected** at synth (`natGateways must be at least 1 ...`) because it would silently disable the gateway you configured. This matters when you switch an existing VPC whose parameters say `natGateways: 0` for some environments: drop `natGatewayProvider` for those environments instead. This stack does not pass `natGateways` at all.

### 3. Two ways to give it addresses; `eip` is not one of them

| `nat.eipMode` | Props | AZ coverage | When |
| --- | --- | --- | --- |
| `auto` (default) | `regionalGateway()` | AWS expands to every AZ where an ENI appears, and contracts again | No allow-listing at the destination |
| `perAzEips` | `regionalGateway({ availabilityZoneAddresses })` | **Only the listed AZs** (manual mode) | The destination allow-lists your addresses, or you need more than one address per AZ for connection count |

#### Do not use `eip` / `allocationId` with a regional gateway

`regionalGateway({ eip })` looks like the way to get one fixed egress address. It synthesizes `AllocationId`, the deployment succeeds, and CDK prints no warning, but EC2 does not use the address. In the deployment, CloudTrail showed `CreateNatGateway` receiving the `AllocationId`; the gateway still came up in automatic mode with AWS-managed addresses, and the EIP stayed unassociated (and billed). Instances left from addresses that were not in the stack output. The result was the same on a new VPC without workloads and on a VPC that already had instances. The VPC, EC2 API and CloudFormation documentation do not describe this combination.

If a destination allow-lists your addresses, use `perAzEips` and register **every** address in `NatPublicIps` (one per AZ or more). This workspace has no single-EIP mode for that reason.

`eip` and `allocationId` cannot be used together (synth error). Both are ignored, with a warning, when `availabilityZoneAddresses` is set.

#### Changing the mode replaces the gateway

Going from `perAzEips` to automatic mode (measured with the `eip` variant) replaced the NAT gateway: the egress addresses changed, and instances in two of the three AZs had no egress for about 14 and 33 seconds. Existing connections do not survive. Choose the mode before you go live, or plan a maintenance window.

#### Manual mode: list every AZ that has a private subnet

In manual mode the gateway does not expand by itself. A private subnet in an AZ that is not listed still gets a default route to the gateway, but its traffic is not served. aws-cdk-lib (verified with 2.276.0) rejects that at synth when it can compare zone names:

```
Subnet is in Availability Zone ap-northeast-1c, which is not listed in `availabilityZoneAddresses` (ap-northeast-1a). ...
```

The check is skipped when an entry uses `availabilityZoneId` (`apne1-az4`) or an unresolved token, and when the VPC's AZs are tokens. This stack therefore builds the list from the same `network.availabilityZones` array it gives to the VPC, so the two cannot drift:

```typescript
const availabilityZoneAddresses = azs.map((availabilityZone) => ({
  availabilityZone,
  allocationIds: eipsFor(availabilityZone).map((eip) => eip.attrAllocationId),
}));
```

Each AZ may appear only once, and each entry needs at least one allocation ID. A regional NAT gateway takes up to 32 addresses per AZ; each address adds 55,000 concurrent connections to one destination (IP, port, protocol). `eipsPerAz` is validated against 1–32.

AZ names map to different physical zones in different accounts. If several accounts must use the same physical zones, the IDs are the stable identifier, but then CDK cannot check coverage for you.

### 4. `maxDrainDuration`

When an address is removed from the gateway, it waits this long for existing connections before releasing the address forcibly. The service default is 350 seconds; CDK accepts whole seconds from 1 to 4000 and rejects other values at synth. Dev uses 120 seconds; leave `maxDrainDurationSeconds` unset to keep the default.

### 5. The gateway waits for the internet gateway attachment

`ec2.Vpc` makes the regional gateway depend on the internet gateway resource but not on `AWS::EC2::VPCGatewayAttachment`. A zonal gateway gets that order indirectly from the public subnet's default route; a VPC with no public subnet has nothing that orders it. The stack adds the dependency explicitly (`natGateway.addResourceDependency(attachment)`). The deployment succeeded with this ordering; whether it fails without it was not tested.

## 🏛️ Well-Architected Alignment

| Pillar | How this architecture addresses it |
| --- | --- |
| Operational Excellence | One gateway ID and one route target for all AZs; EIP mode, AZs and drain in typed parameters; synth-time validation of coverage, counts and drain |
| Security | No public subnet in the VPC, so nothing can be placed with a public IP by mistake; flow logs for rejected traffic; EIPs can be retained for allow-listed egress |
| Reliability | The gateway spans AZs in automatic mode, after an expansion that took about 10 minutes when measured; in manual mode every private-subnet AZ is listed at synth |
| Performance Efficiency | Up to 32 addresses per AZ (`perAzEips`), 55,000 concurrent connections per address and destination |
| Cost Optimization | Billing follows the AZs the gateway is active in; no idle per-AZ public subnets |
| Sustainability | One managed gateway instead of per-AZ infrastructure |

## 💰 Cost

Prices for ap-northeast-1 (Tokyo) from the AWS price list effective 2026-12-01; the per-AZ billing rule is from the [Amazon VPC pricing page](https://aws.amazon.com/vpc/pricing/).

| Item | Unit price | 3 AZs, 730 hours |
| --- | --- | --- |
| Regional NAT gateway | $0.062 per AZ-hour | $135.78 |
| Public IPv4, one per AZ | $0.005 per address-hour | $10.95 |
| **Fixed total** | | **$146.73** |
| Data processing | $0.062 per GB | by traffic |

- A regional NAT gateway is billed **per hour for each AZ it is configured in**. Data processing costs the same as on a zonal gateway, and normal data transfer out is added.
- When the gateway stops serving an AZ (automatic contraction), the charge for that AZ stops.

So for 3 AZs the hourly charge equals three zonal NAT gateways, and it is about **three times a single zonal NAT gateway**, the usual dev setup. What you gain is the per-AZ availability without public subnets, per-AZ route tables or cross-AZ dependence on one zonal gateway. AWS-managed addresses in `auto` mode are billed as public IPv4 addresses too.

## 🔒 Security Considerations

- The VPC has no public subnet, so no instance in it can get a public IP from a subnet setting.
- The gateway is outbound only; return traffic is the only inbound traffic it carries.
- With `retainEips: true` the EIPs survive stack deletion, so an allow-listed address is not lost when the stack is recreated. Release them manually when they are no longer needed (they are billed while allocated).
- Regional NAT gateways do not support private NAT. For private connectivity (for example to on-premises with overlapping CIDRs) use a zonal private NAT gateway.

CDK Nag (`AwsSolutionsChecks`) passes for both modes with no suppressions.

## 📋 Prerequisites

- Node.js 24, AWS CDK CLI, a bootstrapped account
- aws-cdk-lib **2.272.0 or later** (`NatProvider.regionalGateway()`); this workspace uses `^2.276.0`
- The AZ names in `parameters/dev-params.ts` must exist in your account and Region. Regional NAT gateways are not supported in constrained AZs.

## 🚀 Deployment

```bash
cd infrastructure/workspaces/vpc-regional-nat-gateway

export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all

# Coverage and addresses of the gateway
aws ec2 describe-nat-gateways --nat-gateway-ids <RegionalNatGatewayId> --profile ${PROJECT}-${ENV}
```

## 🔬 Observed Results

Measured with one `t4g.nano` per AZ that requested `https://checkip.amazonaws.com` every 5 seconds and logged each change of address (one run per row).

| Check | Result |
| --- | --- |
| Stack creation | `auto` 196 s, `perAzEips` 163 s |
| `auto`, no workload in the VPC | The gateway is `available` with one address in one AZ (1a) |
| `auto`, instances started in 3 AZs | All three left from the 1a address at once; the gateway expanded to 1c and 1d, and those instances switched to their own AZ's address about **10 minutes** after launch, with no failed request |
| `auto`, instance in 1d terminated | The gateway still had its 1d address 40 minutes later, when the test ended. Contraction was not observed, so do not count on it for short-term savings |
| `perAzEips` | Each instance left from the EIP of its own AZ from the first request |
| `regionalGateway({ eip })` | The EIP was never associated; see [design decision 3](#3-two-ways-to-give-it-addresses-eip-is-not-one-of-them) |
| Route tables | The gateway has its own route table with `0.0.0.0/0` → internet gateway, created by AWS and not in the template |

`describe-nat-gateways` shows the mode: `AutoProvisionZones` and `AutoScalingIps` are `enabled` in `auto` and `disabled` in `perAzEips`.

## 🧪 Testing Strategy

```bash
npm test                # all suites
npm run test:unit       # properties of both modes, and the aws-cdk-lib behaviour this README relies on
npm run test:snapshot   # one snapshot per EIP mode
npm run test:compliance # CDK Nag per EIP mode
```

The unit tests also pin the aws-cdk-lib behaviour described above: `natGateways: 3` still gives one gateway, `natGateways: 0` is rejected, `createInternetGateway: false` creates no gateway, an unlisted AZ is rejected in manual mode, an `availabilityZoneId` entry is not checked, `eip` becomes `AllocationId` without a warning, and `eip` with `allocationId` is rejected. If an aws-cdk-lib upgrade changes any of these, the test fails and the README needs updating.

## ⚙️ Customization

| Parameter | Default (dev) | Notes |
| --- | --- | --- |
| `network.vpcCidr` | `10.96.0.0/16` | |
| `network.availabilityZones` | `1a`, `1c`, `1d` | Also the list used for `availabilityZoneAddresses` |
| `network.privateSubnetCidrMask` | `22` | |
| `nat.eipMode` | `auto` | `auto` / `perAzEips` |
| `nat.eipsPerAz` | `1` | `perAzEips` only, 1–32 |
| `nat.maxDrainDurationSeconds` | `120` | `undefined` = service default (350) |
| `nat.retainEips` | `false` | `true` for allow-listed addresses |
| `logRetentionDays` | `7` | Flow log group |

To use the same pattern in the shared `VpcConstruct` (`infrastructure/common/constructs/vpc/vpc.ts`): `NatType.REGIONAL_GATEWAY` already exists in `common/types/vpc.ts`, but `_createNatProvider` does not handle it yet and returns no provider. That change affects every workspace that uses the construct and is left out of this workspace.

## 🔧 Troubleshooting and Limits

| Symptom | Cause |
| --- | --- |
| `natGateways must be at least 1 when natGatewayProvider is a Regional NAT Gateway` | `natGateways: 0` with a regional provider. Remove `natGatewayProvider` instead |
| `Subnet is in Availability Zone ... not listed in availabilityZoneAddresses` | Manual mode without every private-subnet AZ. Add the AZ, or use automatic mode |
| No `AWS::EC2::NatGateway` in the template | `createInternetGateway: false`, or only isolated subnets |
| Traffic from a new AZ leaves from another AZ for a while | Automatic mode can take **up to 60 minutes** to expand to a new AZ; until then the traffic is processed in an existing AZ (cross-AZ) |
| Egress leaves from an address other than the EIP you passed | `eip` / `allocationId` has no effect on a regional gateway. Use `availabilityZoneAddresses` |
| Existing connections drop when moving from zonal to regional | Converting resets connections. Plan a maintenance window; reusing the zonal EIPs means deleting the zonal gateways first |

## 🧹 Cleanup

```bash
npm run stage:destroy:all
# With retainEips: true, release the retained EIPs when no longer needed
aws ec2 describe-addresses --filters Name=tag:Name,Values=${PROJECT}-${ENV}-regional-nat-* --profile ${PROJECT}-${ENV}
```

## 📚 References

- [aws-cdk-lib aws-ec2: Using Regional NAT Gateways](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_ec2-readme.html)
- [Regional NAT gateways - Amazon VPC User Guide](https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateways-regional.html)
- [Amazon VPC pricing](https://aws.amazon.com/vpc/pricing/)
- Related workspaces: [vpc-basics](../vpc-basics/) (zonal NAT gateway), [vpc-natinstance-v2](../vpc-natinstance-v2/) (NAT instance)
