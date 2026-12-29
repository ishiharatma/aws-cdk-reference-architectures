import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams, RegionalNatParams } from 'parameters/environments';

/** Properties for {@link VpcRegionalNatGatewayStack}. */
export interface VpcRegionalNatGatewayStackProps extends cdk.StackProps {
  readonly project: string;
  readonly environment: Environment;
  readonly envParams: EnvParams;
}

/** A regional NAT gateway serves at most 32 addresses per AZ. */
export const MAX_EIPS_PER_AZ = 32;

/**
 * Reject NAT parameters that CDK would accept but that do not make sense for this pattern.
 *
 * CDK itself validates `maxDrainDuration` (1-4000 s), duplicate AZs and empty allocation ID lists.
 */
export function validateNatParams(nat: RegionalNatParams, availabilityZones: string[]): void {
  if (availabilityZones.length === 0) {
    throw new Error('network.availabilityZones must list at least one Availability Zone.');
  }
  if (nat.eipMode === 'perAzEips') {
    if (!Number.isInteger(nat.eipsPerAz) || nat.eipsPerAz < 1 || nat.eipsPerAz > MAX_EIPS_PER_AZ) {
      throw new Error(
        `nat.eipsPerAz must be an integer from 1 to ${MAX_EIPS_PER_AZ}, got ${nat.eipsPerAz}.`
      );
    }
  }
}

/**
 * VPC with private subnets only, whose internet egress goes through one Regional NAT Gateway.
 *
 * The gateway is created at the VPC level (`AvailabilityMode: regional`), so there are no public
 * subnets and no NAT gateway per AZ. The VPC still needs an internet gateway: `ec2.Vpc` creates
 * the NAT gateway only when it creates the internet gateway.
 */
export class VpcRegionalNatGatewayStack extends cdk.Stack {
  public readonly vpc: ec2.IVpc;
  /** EIPs created by this stack (none in `auto` mode). */
  public readonly eips: ec2.CfnEIP[];
  /** ID of the Regional NAT Gateway. */
  public readonly natGatewayId: string;

  /** Creates the EIPs (when needed), the VPC with its Regional NAT Gateway, and flow logs. */
  constructor(scope: Construct, id: string, props: VpcRegionalNatGatewayStackProps) {
    super(scope, id, props);
    const p = props.envParams;
    const azs = p.network.availabilityZones;
    const prefix = `${props.project}-${props.environment}-regional-nat`;
    validateNatParams(p.nat, azs);

    // ----- Elastic IPs -----------------------------------------------------------------
    const createEip = (name: string): ec2.CfnEIP => {
      const eip = new ec2.CfnEIP(this, name, {
        domain: 'vpc',
        tags: [{ key: 'Name', value: `${prefix}-${name}` }],
      });
      eip.applyRemovalPolicy(
        p.nat.retainEips ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY
      );
      return eip;
    };

    let natGatewayProvider: ec2.RegionalNatGatewayProvider;
    const maxDrainDuration =
      p.nat.maxDrainDurationSeconds !== undefined
        ? cdk.Duration.seconds(p.nat.maxDrainDurationSeconds)
        : undefined;

    switch (p.nat.eipMode) {
      case 'auto':
        // Automatic mode: AWS allocates the addresses and expands to every AZ with a workload.
        this.eips = [];
        natGatewayProvider = ec2.NatProvider.regionalGateway({ maxDrainDuration });
        break;
      case 'fixedEip': {
        // One stack-managed address; AZ coverage stays automatic.
        const eip = createEip('NatEip');
        this.eips = [eip];
        natGatewayProvider = ec2.NatProvider.regionalGateway({ eip, maxDrainDuration });
        break;
      }
      case 'perAzEips': {
        // Manual mode: the gateway serves only the listed AZs and never expands by itself,
        // so the list is built from the same AZs that are given to the VPC below.
        this.eips = [];
        const availabilityZoneAddresses: ec2.AvailabilityZoneAddress[] = azs.map(
          (availabilityZone) => {
            const suffix = availabilityZone.slice(-1).toUpperCase();
            const eips = Array.from({ length: p.nat.eipsPerAz }, (_, i) =>
              createEip(`NatEip${suffix}${i + 1}`)
            );
            this.eips.push(...eips);
            return { availabilityZone, allocationIds: eips.map((eip) => eip.attrAllocationId) };
          }
        );
        natGatewayProvider = ec2.NatProvider.regionalGateway({
          availabilityZoneAddresses,
          maxDrainDuration,
        });
        break;
      }
      default: {
        const unknown: never = p.nat.eipMode;
        throw new Error(`Unknown nat.eipMode: ${String(unknown)}`);
      }
    }

    // ----- VPC -------------------------------------------------------------------------
    const flowLogGroup = new logs.LogGroup(this, 'FlowLogGroup', {
      retention: p.logRetentionDays,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: prefix,
      ipAddresses: ec2.IpAddresses.cidr(p.network.vpcCidr),
      availabilityZones: azs,
      // No public subnet: a regional NAT gateway is not placed in a subnet.
      subnetConfiguration: [
        {
          name: 'Private',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: p.network.privateSubnetCidrMask,
        },
      ],
      natGatewayProvider,
      // `natGateways` is left out: it is ignored for a regional gateway (one gateway covers every AZ),
      // and a value below 1 is rejected.
      // `createInternetGateway` keeps its default (true). With `false` the VPC creates no NAT gateway.
      flowLogs: {
        Reject: {
          destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
          trafficType: ec2.FlowLogTrafficType.REJECT,
        },
      },
    });

    this.vpc = vpc;

    const [gateway] = natGatewayProvider.configuredGateways;
    if (!gateway) {
      throw new Error(
        'The Regional NAT Gateway was not created. Check that the VPC has an internet gateway.'
      );
    }
    this.natGatewayId = gateway.gatewayId;

    // `ec2.Vpc` makes the regional gateway depend on the internet gateway, but not on its
    // attachment to the VPC. A zonal gateway gets that order through the public subnet's default
    // route; with no public subnet nothing else orders it, so wait for the attachment explicitly.
    const attachment = vpc.node.findChild('VPCGW') as ec2.CfnVPCGatewayAttachment;
    const natGatewayResource = vpc.node.findChild('RegionalNatGateway') as ec2.CfnNatGateway;
    natGatewayResource.addResourceDependency(attachment);

    // ----- Outputs ---------------------------------------------------------------------
    new cdk.CfnOutput(this, 'VpcId', { value: this.vpc.vpcId });
    new cdk.CfnOutput(this, 'RegionalNatGatewayId', {
      value: this.natGatewayId,
      description: 'Check coverage with: aws ec2 describe-nat-gateways --nat-gateway-ids <id>',
    });
    new cdk.CfnOutput(this, 'PrivateSubnetIds', {
      value: cdk.Fn.join(
        ',',
        this.vpc.privateSubnets.map((subnet) => subnet.subnetId)
      ),
    });
    if (this.eips.length > 0) {
      new cdk.CfnOutput(this, 'NatPublicIps', {
        value: cdk.Fn.join(
          ',',
          this.eips.map((eip) => eip.attrPublicIp)
        ),
        description: 'Egress addresses to allow-list at the destination',
      });
    }
  }
}
