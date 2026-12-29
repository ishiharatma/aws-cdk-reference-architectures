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

    test('ALB exists and is not internet-facing', () => {
        template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
            Scheme: 'internal',
        });
    });

    test('CloudFront distribution exists', () => {
        template.resourceCountIs('AWS::CloudFront::Distribution', 1);
    });
});

describe('FisStack', () => {
    const template = Template.fromStack(fisStack);

    test('Exactly 4 FIS experiment templates are created', () => {
        template.resourceCountIs('AWS::FIS::ExperimentTemplate', 4);
    });

    test('All FIS templates have stop conditions', () => {
        const templates = template.findResources('AWS::FIS::ExperimentTemplate');
        Object.values(templates).forEach((t: any) => {
            const stopConditions = t.Properties.StopConditions;
            expect(stopConditions).toBeDefined();
            expect(stopConditions.length).toBeGreaterThan(0);
            expect(stopConditions[0].Source).toBe('aws:cloudwatch:alarm');
        });
    });
});
