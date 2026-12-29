/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template } from 'aws-cdk-lib/assertions';
import { makeStacks } from '../helpers/make-stacks';

/**
 * Fine-grained assertions for the scenario stacks.
 */
const { baseStack, appStack, fisStack } = makeStacks();

describe('BaseStack', () => {
    const template = Template.fromStack(baseStack);

    test('DynamoDB table exists with PAY_PER_REQUEST billing', () => {
        template.hasResourceProperties('AWS::DynamoDB::Table', {
            BillingMode: 'PAY_PER_REQUEST',
        });
    });
});

describe('AppStack', () => {
    const template = Template.fromStack(appStack);

    test('Lambda function uses Python 3.13 runtime', () => {
        template.hasResourceProperties('AWS::Lambda::Function', {
            Runtime: 'python3.13',
        });
    });

    test('CloudFront distribution exists', () => {
        template.resourceCountIs('AWS::CloudFront::Distribution', 1);
    });

    test('API Gateway HTTP API exists', () => {
        template.resourceCountIs('AWS::ApiGatewayV2::Api', 1);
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
