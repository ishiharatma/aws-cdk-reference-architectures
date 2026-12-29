/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template, Match } from 'aws-cdk-lib/assertions';
import { makeStacks } from '../helpers/make-stacks';

/**
 * Fine-grained assertions for the scenario stacks.
 */
const { baseStack, appStack, fisStack } = makeStacks();

describe('BaseStack', () => {
    const template = Template.fromStack(baseStack);

    test('Aurora cluster has at least one reader', () => {
        template.resourceCountIs('AWS::RDS::DBInstance', 2); // writer + reader
    });
});

describe('AppStack', () => {
    const template = Template.fromStack(appStack);

    test('ECS service has execute-command DISABLED (required for aws:ecs:task-* FIS actions)', () => {
        template.hasResourceProperties('AWS::ECS::Service', {
            EnableExecuteCommand: false,
        });
    });

    test('Task definition is wired for aws:ecs:task-* fault injection', () => {
        template.hasResourceProperties('AWS::ECS::TaskDefinition', {
            EnableFaultInjection: true,
            PidMode: 'task',
        });
    });

    test('Task definition includes the FIS SSM agent sidecar', () => {
        template.hasResourceProperties('AWS::ECS::TaskDefinition', {
            ContainerDefinitions: Match.arrayWith([
                Match.objectLike({ Name: 'amazon-ssm-agent', Essential: false }),
            ]),
        });
    });

    test('ALB is internal (not internet-facing)', () => {
        template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
            Scheme: 'internal',
        });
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
