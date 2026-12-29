*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

# VPC with a Regional NAT Gateway: private subnets only, one gateway for every AZ - AWS CDK Reference Architecture

![Level 200](https://img.shields.io/badge/Level-200-blue)
![AWS CDK](https://img.shields.io/badge/AWS%20CDK-2.276-blue)
![Amazon VPC](https://img.shields.io/badge/Amazon%20VPC-Regional%20NAT%20Gateway-8C4FFF)

A zonal NAT gateway lives in one public subnet of one AZ, so a highly available VPC needs a public subnet and a NAT gateway in every AZ, plus a route table per AZ. A **Regional NAT Gateway** is created at the VPC level instead: it needs no public subnet, spans the AZs where you have workloads, and every private subnet routes `0.0.0.0/0` to the same gateway ID.

Since aws-cdk-lib v2.272.0 the L2 `Vpc` creates one with `natGatewayProvider: ec2.NatProvider.regionalGateway()`. This workspace builds a VPC with **private subnets only** and a Regional NAT Gateway, and shows the three ways to give it Elastic IPs (AWS-managed, one fixed EIP, EIPs per AZ with `availabilityZoneAddresses`) together with the traps of the L2 integration.

> **Status: not yet deployed.** Synth, unit, snapshot and CDK Nag tests pass with aws-cdk-lib 2.276.0. The pattern is registered as `draft` until it has been deployed and verified against a real account.

![Architecture](./overview.drawio.svg)

## 📑 Table of Contents

- [Architecture Overview](#️-architecture-overview)
- [Design Decisions and Best Practices](#-design-decisions-and-best-practices)
- [Well-Architected Alignment](#️-well-architected-alignment)
- [Cost](#-cost)
- [Security Considerations](#-security-considerations)
- [Prerequisites](#-prerequisites)
- [Deployment](#-deployment)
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
| Elastic IPs | `nat.eipMode`: `auto` (none in the stack), `fixedEip` (1), `perAzEips` (`eipsPerAz` × AZs) | See [design decision 3](#3-three-ways-to-give-it-addresses) |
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

### 3. Three ways to give it addresses

| `nat.eipMode` | Props | AZ coverage | When |
| --- | --- | --- | --- |
| `auto` (default) | `regionalGateway()` | AWS expands to every AZ where an ENI appears, and contracts again | No allow-listing at the destination |
| `fixedEip` | `regionalGateway({ eip })` (or `allocationId`) | Automatic | A partner allow-lists one stack-managed address |
| `perAzEips` | `regionalGateway({ availabilityZoneAddresses })` | **Only the listed AZs** (manual mode) | You need known addresses per AZ, or more than one address per AZ for connection count |

`eip` and `allocationId` cannot be used together (synth error). Both are ignored, with a warning, when `availabilityZoneAddresses` is set.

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

`ec2.Vpc` makes the regional gateway depend on the internet gateway resource but not on `AWS::EC2::VPCGatewayAttachment`. A zonal gateway gets that order indirectly from the public subnet's default route; a VPC with no public subnet has nothing that orders it. The stack adds the dependency explicitly (`natGateway.addResourceDependency(attachment)`). This is a defensive ordering that has not yet been confirmed by a deployment.

## 🏛️ Well-Architected Alignment

| Pillar | How this architecture addresses it |
| --- | --- |
| Operational Excellence | One gateway ID and one route target for all AZs; EIP mode, AZs and drain in typed parameters; synth-time validation of coverage, counts and drain |
| Security | No public subnet in the VPC, so nothing can be placed with a public IP by mistake; flow logs for rejected traffic; EIPs can be retained for allow-listed egress |
| Reliability | The gateway spans AZs in automatic mode; in manual mode every private-subnet AZ is listed at synth |
| Performance Efficiency | Up to 32 addresses per AZ (`perAzEips`), 55,000 concurrent connections per address and destination |
| Cost Optimization | Billing follows the AZs the gateway is active in; no idle per-AZ public subnets |
| Sustainability | One managed gateway instead of per-AZ infrastructure |

## 💰 Cost

From the [Amazon VPC pricing page](https://aws.amazon.com/vpc/pricing/) (US East (Ohio) example, read 2026-12-29):

- A regional NAT gateway is billed **per hour for each AZ it is configured in**: $0.045 per AZ-hour in the example, so 3 AZs are $0.135 per hour.
- Data processing is the same as a zonal gateway ($0.045 per GB in the example), plus normal data transfer out.
- When the gateway stops serving an AZ (automatic contraction), the charge for that AZ stops.

So for 3 AZs the hourly charge equals three zonal NAT gateways, and it is about **three times a single zonal NAT gateway**, the usual dev setup. What you gain is the per-AZ availability without public subnets, per-AZ route tables or cross-AZ dependence on one zonal gateway. The page has no Tokyo figures; check ap-northeast-1 prices with the Pricing API before you estimate. Public IPv4 addresses (the EIPs, including AWS-managed ones in `auto` mode) are billed per address-hour on top.

## 🔒 Security Considerations

- The VPC has no public subnet, so no instance in it can get a public IP from a subnet setting.
- The gateway is outbound only; return traffic is the only inbound traffic it carries.
- With `retainEips: true` the EIPs survive stack deletion, so an allow-listed address is not lost when the stack is recreated. Release them manually when they are no longer needed (they are billed while allocated).
- Regional NAT gateways do not support private NAT. For private connectivity (for example to on-premises with overlapping CIDRs) use a zonal private NAT gateway.

CDK Nag (`AwsSolutionsChecks`) passes for all three modes with no suppressions.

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

## 🧪 Testing Strategy

```bash
npm test                # all suites
npm run test:unit       # properties of the three modes, and the aws-cdk-lib behaviour this README relies on
npm run test:snapshot   # one snapshot per EIP mode
npm run test:compliance # CDK Nag per EIP mode
```

The unit tests also pin the aws-cdk-lib behaviour described above: `natGateways: 3` still gives one gateway, `natGateways: 0` is rejected, `createInternetGateway: false` creates no gateway, an unlisted AZ is rejected in manual mode, an `availabilityZoneId` entry is not checked, and `eip` with `allocationId` is rejected. If an aws-cdk-lib upgrade changes any of these, the test fails and the README needs updating.

## ⚙️ Customization

| Parameter | Default (dev) | Notes |
| --- | --- | --- |
| `network.vpcCidr` | `10.96.0.0/16` | |
| `network.availabilityZones` | `1a`, `1c`, `1d` | Also the list used for `availabilityZoneAddresses` |
| `network.privateSubnetCidrMask` | `22` | |
| `nat.eipMode` | `auto` | `auto` / `fixedEip` / `perAzEips` |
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
