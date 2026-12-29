# Regional NAT Gateway

Measured while deploy-verifying `vpc-regional-nat-gateway` (ap-northeast-1, December 2026, aws-cdk-lib 2.276.0) with one
`t4g.nano` per AZ requesting `https://checkip.amazonaws.com` every 5 seconds. One run per measurement.

## `AllocationId` is accepted and then ignored

`ec2.NatProvider.regionalGateway({ eip })` (or `allocationId`) looks like the way to get one fixed egress address. It
synthesizes `AllocationId` next to `AvailabilityMode: regional`, CDK prints no warning, and the stack reaches
`CREATE_COMPLETE`. The EIP is never used:

- CloudTrail `CreateNatGateway` shows the `AllocationId` in the request, with no `errorCode`.
- `describe-nat-gateways` shows only other allocation IDs, `AutoProvisionZones: enabled`, `AutoScalingIps: enabled`.
- `describe-addresses` shows the EIP without an `AssociationId` (still billed), and the gateway's addresses with
  `ServiceManaged: rnat`.

Same result on a new VPC with no workload and on a VPC with running instances. The VPC user guide, the `CreateNatGateway`
API reference and the CloudFormation reference do not describe the combination.

**Fix:** for allow-listed egress use `availabilityZoneAddresses` (manual mode) and register the addresses of every AZ.
Do not trust a stack output of the EIP: compare it with the address the destination sees.

## Automatic mode: AZ expansion

- With no workload the gateway becomes `available` with one address in one AZ.
- Instances started in three AZs had egress at once, all through that first AZ. The new AZs appeared as `associating`
  about 3.5 minutes after launch, and egress switched to the per-AZ addresses about 10 minutes after launch. No request
  failed. The documentation says up to 60 minutes.
- On a VPC that already had instances in three AZs, a new gateway came up with all three AZs.
- After the only instance in an AZ was terminated, the gateway still held that AZ's address 40 minutes later (end of the
  test). Contraction is documented without a time; the per-AZ charge continues until it happens.

## Changing the mode replaces the gateway

An update from `AvailabilityZoneAddresses` to automatic mode created a new gateway, moved the routes, then deleted the old
one (about 3.5 minutes in total). Egress addresses changed, and two of three AZs lost egress for about 14 and 33 seconds.

## The gateway owns a route table

AWS creates a route table associated with the gateway itself (`0.0.0.0/0` to the internet gateway). It is not in the
template; the ID is `RouteTableId` in `describe-nat-gateways`.
