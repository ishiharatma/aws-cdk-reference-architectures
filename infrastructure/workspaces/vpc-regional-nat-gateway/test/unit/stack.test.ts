/* eslint-disable @typescript-eslint/no-explicit-any */
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { MAX_EIPS_PER_AZ, validateNatParams } from 'lib/stacks/vpc-regional-nat-gateway-stack';
import { buildStack, testEnv, testParams } from '../helpers/stack';

const AZS = ['ap-northeast-1a', 'ap-northeast-1c', 'ap-northeast-1d'];

const natGateway = (template: Template): { id: string; resource: any } => {
  const gateways = template.findResources('AWS::EC2::NatGateway');
  const ids = Object.keys(gateways);
  expect(ids).toHaveLength(1);
  return { id: ids[0], resource: gateways[ids[0]] };
};

describe('VpcRegionalNatGatewayStack', () => {
  describe('network (auto mode)', () => {
    const template = Template.fromStack(buildStack());

    test('has only private subnets, one per listed AZ', () => {
      template.resourceCountIs('AWS::EC2::Subnet', 3);
      AZS.forEach((az) => {
        template.hasResourceProperties('AWS::EC2::Subnet', {
          AvailabilityZone: az,
          MapPublicIpOnLaunch: false,
        });
      });
      const types = Object.values(template.findResources('AWS::EC2::Subnet')).map(
        (subnet: any) =>
          subnet.Properties.Tags.find((tag: any) => tag.Key === 'aws-cdk:subnet-type').Value
      );
      expect(new Set(types)).toEqual(new Set(['Private']));
    });

    test('creates one regional, public NAT gateway at the VPC level (no subnet)', () => {
      const { resource } = natGateway(template);
      expect(resource.Properties).toMatchObject({
        AvailabilityMode: 'regional',
        ConnectivityType: 'public',
      });
      expect(resource.Properties.SubnetId).toBeUndefined();
      expect(resource.Properties.VpcId.Ref).toMatch(/^Vpc/);
    });

    test('routes every private subnet to the same NAT gateway', () => {
      const { id } = natGateway(template);
      const routes = Object.values(template.findResources('AWS::EC2::Route'));
      expect(routes).toHaveLength(3);
      routes.forEach((route: any) => {
        expect(route.Properties).toMatchObject({
          DestinationCidrBlock: '0.0.0.0/0',
          NatGatewayId: { 'Fn::GetAtt': [id, 'NatGatewayId'] },
        });
      });
    });

    test('keeps the internet gateway and waits for its attachment', () => {
      template.resourceCountIs('AWS::EC2::InternetGateway', 1);
      const attachments = template.findResources('AWS::EC2::VPCGatewayAttachment');
      const [attachmentId] = Object.keys(attachments);
      expect(natGateway(template).resource.DependsOn).toEqual(
        expect.arrayContaining([attachmentId])
      );
    });

    test('lets AWS allocate the addresses', () => {
      template.resourceCountIs('AWS::EC2::EIP', 0);
      const { resource } = natGateway(template);
      expect(resource.Properties.AllocationId).toBeUndefined();
      expect(resource.Properties.AvailabilityZoneAddresses).toBeUndefined();
    });

    test('sets the drain duration', () => {
      expect(natGateway(template).resource.Properties.MaxDrainDurationSeconds).toBe(120);
    });

    test('records rejected traffic in VPC flow logs', () => {
      template.hasResourceProperties('AWS::EC2::FlowLog', {
        TrafficType: 'REJECT',
        LogDestinationType: 'cloud-watch-logs',
      });
      template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
    });

    test('outputs the gateway but no public IPs', () => {
      template.hasOutput('RegionalNatGatewayId', {});
      expect(template.findOutputs('NatPublicIps')).toEqual({});
    });
  });

  describe('perAzEips mode', () => {
    test('lists every AZ of the VPC with its own EIPs', () => {
      const template = Template.fromStack(
        buildStack({ nat: { eipMode: 'perAzEips', eipsPerAz: 2 } })
      );
      template.resourceCountIs('AWS::EC2::EIP', 6);
      const { resource } = natGateway(template);
      expect(resource.Properties.AllocationId).toBeUndefined();
      const addresses = resource.Properties.AvailabilityZoneAddresses;
      expect(addresses.map((a: any) => a.AvailabilityZone)).toEqual(AZS);
      addresses.forEach((a: any) => expect(a.AllocationIds).toHaveLength(2));
    });

    test('outputs the public IPs', () => {
      const template = Template.fromStack(buildStack({ nat: { eipMode: 'perAzEips' } }));
      template.hasOutput('NatPublicIps', {});
    });

    test('follows the AZ list given to the VPC', () => {
      const template = Template.fromStack(
        buildStack({
          nat: { eipMode: 'perAzEips' },
          network: { availabilityZones: AZS.slice(0, 2) },
        })
      );
      template.resourceCountIs('AWS::EC2::Subnet', 2);
      const addresses = natGateway(template).resource.Properties.AvailabilityZoneAddresses;
      expect(addresses.map((a: any) => a.AvailabilityZone)).toEqual(AZS.slice(0, 2));
    });

    test.each([0, MAX_EIPS_PER_AZ + 1, 1.5])('rejects eipsPerAz = %p', (eipsPerAz) => {
      expect(() => buildStack({ nat: { eipMode: 'perAzEips', eipsPerAz } })).toThrow(/eipsPerAz/);
    });
  });

  describe('options', () => {
    test('retains the EIPs when asked', () => {
      const template = Template.fromStack(
        buildStack({ nat: { eipMode: 'perAzEips', retainEips: true } })
      );
      template.hasResource('AWS::EC2::EIP', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
      });
    });

    test('leaves the drain duration to the service default when unset', () => {
      const template = Template.fromStack(
        buildStack({ nat: { maxDrainDurationSeconds: undefined } })
      );
      expect(natGateway(template).resource.Properties.MaxDrainDurationSeconds).toBeUndefined();
    });

    test('rejects a drain duration over 4000 seconds (CDK validation)', () => {
      expect(() => buildStack({ nat: { maxDrainDurationSeconds: 4001 } })).toThrow(
        /maxDrainDuration/
      );
    });

    test('rejects an empty AZ list', () => {
      expect(() => validateNatParams(testParams().nat, [])).toThrow(/availabilityZones/);
    });
  });
});

/**
 * Behaviour of `ec2.Vpc` + `NatProvider.regionalGateway()` that the stack relies on or avoids.
 * These pin the aws-cdk-lib behaviour the README describes.
 */
describe('aws-cdk-lib behaviour of NatProvider.regionalGateway()', () => {
  const newStack = () => new cdk.Stack(new cdk.App(), 'Probe', { env: testEnv });
  const privateOnly: ec2.SubnetConfiguration[] = [
    { name: 'Private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
  ];

  test('ignores natGateways: one gateway even when 3 are requested', () => {
    const stack = newStack();
    new ec2.Vpc(stack, 'Vpc', {
      availabilityZones: AZS,
      subnetConfiguration: privateOnly,
      natGateways: 3,
      natGatewayProvider: ec2.NatProvider.regionalGateway(),
    });
    Template.fromStack(stack).resourceCountIs('AWS::EC2::NatGateway', 1);
  });

  test('rejects natGateways: 0', () => {
    const stack = newStack();
    expect(
      () =>
        new ec2.Vpc(stack, 'Vpc', {
          availabilityZones: AZS,
          subnetConfiguration: privateOnly,
          natGateways: 0,
          natGatewayProvider: ec2.NatProvider.regionalGateway(),
        })
    ).toThrow(/natGateways/);
  });

  test('creates no NAT gateway at all when createInternetGateway is false', () => {
    const stack = newStack();
    const provider = ec2.NatProvider.regionalGateway();
    new ec2.Vpc(stack, 'Vpc', {
      availabilityZones: AZS,
      subnetConfiguration: privateOnly,
      createInternetGateway: false,
      natGatewayProvider: provider,
    });
    Template.fromStack(stack).resourceCountIs('AWS::EC2::NatGateway', 0);
    expect(provider.configuredGateways).toEqual([]);
  });

  test('rejects a private subnet in an AZ missing from availabilityZoneAddresses', () => {
    const stack = newStack();
    const eip = new ec2.CfnEIP(stack, 'Eip');
    expect(
      () =>
        new ec2.Vpc(stack, 'Vpc', {
          availabilityZones: AZS,
          subnetConfiguration: privateOnly,
          natGatewayProvider: ec2.NatProvider.regionalGateway({
            availabilityZoneAddresses: [
              { availabilityZone: AZS[0], allocationIds: [eip.attrAllocationId] },
            ],
          }),
        })
    ).toThrow(/not listed in `availabilityZoneAddresses`/);
  });

  test('cannot check availabilityZoneId entries at synthesis time', () => {
    const stack = newStack();
    const eip = new ec2.CfnEIP(stack, 'Eip');
    expect(
      () =>
        new ec2.Vpc(stack, 'Vpc', {
          availabilityZones: AZS,
          subnetConfiguration: privateOnly,
          natGatewayProvider: ec2.NatProvider.regionalGateway({
            availabilityZoneAddresses: [
              { availabilityZoneId: 'apne1-az4', allocationIds: [eip.attrAllocationId] },
            ],
          }),
        })
    ).not.toThrow();
  });

  // EC2 accepts this AllocationId and then ignores it (deploy-verified), and CDK does not warn.
  test('passes eip through as AllocationId without a warning', () => {
    const stack = newStack();
    const eip = new ec2.CfnEIP(stack, 'Eip');
    new ec2.Vpc(stack, 'Vpc', {
      availabilityZones: AZS,
      subnetConfiguration: privateOnly,
      natGatewayProvider: ec2.NatProvider.regionalGateway({ eip }),
    });
    const { resource } = natGateway(Template.fromStack(stack));
    expect(resource.Properties.AllocationId).toEqual({ 'Fn::GetAtt': ['Eip', 'AllocationId'] });
    Annotations.fromStack(stack).hasNoWarning('*', Match.anyValue());
  });

  test('rejects allocationId together with eip', () => {
    const stack = newStack();
    const eip = new ec2.CfnEIP(stack, 'Eip');
    expect(() =>
      ec2.NatProvider.regionalGateway({ eip, allocationId: eip.attrAllocationId })
    ).toThrow(/allocationId/);
  });
});
