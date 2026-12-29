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

    test('Exactly 2 SQS queues exist (main queue + DLQ)', () => {
        template.resourceCountIs('AWS::SQS::Queue', 2);
    });

    test('Main queue has a redrive policy with maxReceiveCount 3', () => {
        template.hasResourceProperties('AWS::SQS::Queue', {
            RedrivePolicy: {
                maxReceiveCount: 3,
            },
            VisibilityTimeout: 60,
        });
    });
});

describe('AppStack', () => {
    const template = Template.fromStack(appStack);

    test('Exactly 2 Lambda functions use Python 3.13 runtime', () => {
        const fns = template.findResources('AWS::Lambda::Function', {
            Properties: { Runtime: 'python3.13' },
        });
        expect(Object.keys(fns)).toHaveLength(2);
    });

    test('Consumer Lambda has an SQS event source mapping with BatchSize 5', () => {
        template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
            BatchSize: 5,
            FunctionResponseTypes: ['ReportBatchItemFailures'],
        });
    });

    test('Producer Lambda has a Function URL with IAM auth', () => {
        template.hasResourceProperties('AWS::Lambda::Url', {
            AuthType: 'AWS_IAM',
        });
    });
});

describe('FisStack', () => {
    const template = Template.fromStack(fisStack);

    test('Exactly 3 FIS experiment templates are created', () => {
        template.resourceCountIs('AWS::FIS::ExperimentTemplate', 3);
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

    test('All FIS templates use a real aws:lambda:function action', () => {
        const validActionIds = [
            'aws:lambda:invocation-error',
            'aws:lambda:invocation-add-delay',
        ];
        const templates = template.findResources('AWS::FIS::ExperimentTemplate');
        Object.values(templates).forEach((t: any) => {
            const actions = t.Properties.Actions;
            Object.values(actions).forEach((action: any) => {
                expect(validActionIds).toContain(action.ActionId);
            });
        });
    });
});
