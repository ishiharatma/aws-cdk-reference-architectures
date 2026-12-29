/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template } from 'aws-cdk-lib/assertions';
import { makeStacks } from '../helpers/make-stacks';

/**
 * Fine-grained assertions for the scenario stacks.
 */
const { baseStack, appStack, fisStack } = makeStacks();

describe('BaseStack', () => {
    const template = Template.fromStack(baseStack);

    test('VPC exists', () => {
        template.resourceCountIs('AWS::EC2::VPC', 1);
    });

    test('VPC spans 2 Availability Zones (2 private-with-egress subnets)', () => {
        expect(baseStack.appSubnets).toHaveLength(2);
        expect(baseStack.azSubnetArns).toHaveLength(2);
    });

    test('Aurora cluster exists with encrypted storage', () => {
        template.hasResourceProperties('AWS::RDS::DBCluster', {
            StorageEncrypted: true,
        });
    });
});

describe('AppStack', () => {
    const template = Template.fromStack(appStack);

    test('Auto Scaling Group exists', () => {
        template.resourceCountIs('AWS::AutoScaling::AutoScalingGroup', 1);
    });

    test('Auto Scaling Group has AvailabilityZoneImpairmentPolicy with ZonalShiftEnabled', () => {
        template.hasResourceProperties('AWS::AutoScaling::AutoScalingGroup', {
            AvailabilityZoneImpairmentPolicy: {
                ZonalShiftEnabled: true,
                ImpairedZoneHealthCheckBehavior: 'ReplaceUnhealthy',
            },
        });
    });

    test('Auto Scaling Group has a 100/150 instance maintenance policy', () => {
        template.hasResourceProperties('AWS::AutoScaling::AutoScalingGroup', {
            InstanceMaintenancePolicy: {
                MinHealthyPercentage: 100,
                MaxHealthyPercentage: 150,
            },
        });
    });

    test('NLB exists and is internet-facing', () => {
        template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
            Type: 'network',
            Scheme: 'internet-facing',
        });
    });

    test('Target group is TCP on port 80', () => {
        template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
            Protocol: 'TCP',
            Port: 80,
        });
    });
});

describe('FisStack', () => {
    const template = Template.fromStack(fisStack);

    test('Exactly 1 FIS experiment template is created', () => {
        template.resourceCountIs('AWS::FIS::ExperimentTemplate', 1);
    });

    test('The FIS template has a stop condition', () => {
        const templates = template.findResources('AWS::FIS::ExperimentTemplate');
        Object.values(templates).forEach((t: any) => {
            const stopConditions = t.Properties.StopConditions;
            expect(stopConditions).toBeDefined();
            expect(stopConditions.length).toBeGreaterThan(0);
            expect(stopConditions[0].Source).toBe('aws:cloudwatch:alarm');
        });
    });

    test('H-1 uses aws:network:disrupt-connectivity targeting aws:ec2:subnet', () => {
        const templates = template.findResources('AWS::FIS::ExperimentTemplate');
        const disruptTemplates = Object.values(templates).filter((t: any) =>
            Object.values(t.Properties.Actions).some(
                (a: any) => a.ActionId === 'aws:network:disrupt-connectivity',
            ),
        );
        expect(disruptTemplates).toHaveLength(1);
        disruptTemplates.forEach((t: any) => {
            const targets: any = Object.values(t.Properties.Targets)[0];
            expect(targets.ResourceType).toBe('aws:ec2:subnet');
        });
    });
});
