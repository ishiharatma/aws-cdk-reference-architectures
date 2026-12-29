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

    test('Exactly 5 Lambda functions use Python 3.13 runtime', () => {
        // resourceCountIs on the unfiltered type would also catch the S3
        // auto-delete-objects provider Lambda (Node.js runtime) that
        // fisConfigBucket's autoDeleteObjects:true wires up — filter by
        // runtime instead, matching Architecture B's pattern.
        const fns = template.findResources('AWS::Lambda::Function', {
            Properties: { Runtime: 'python3.13' },
        });
        expect(Object.keys(fns)).toHaveLength(5);
    });

    test('Exactly 1 Standard Step Functions state machine', () => {
        template.resourceCountIs('AWS::StepFunctions::StateMachine', 1);
        template.hasResourceProperties('AWS::StepFunctions::StateMachine', {
            StateMachineType: 'STANDARD',
            TracingConfiguration: { Enabled: true },
        });
    });

    test('State machine definition contains all 5 Saga task states', () => {
        const resources = template.findResources('AWS::StepFunctions::StateMachine');
        const stateMachine = Object.values(resources)[0] as any;
        const definitionString = JSON.stringify(
            stateMachine.Properties.DefinitionString,
        );
        ['ReserveInventory', 'ProcessPayment', 'ConfirmOrder'].forEach((state) => {
            expect(definitionString).toContain(state);
        });
        expect(definitionString).toContain('ReleaseInventoryCompensation');
        expect(definitionString).toContain('RefundPaymentCompensation1');
        expect(definitionString).toContain('ReleaseInventoryCompensation2');
    });
});

describe('FisStack', () => {
    const template = Template.fromStack(fisStack);

    test('Exactly 3 FIS experiment templates are created', () => {
        template.resourceCountIs('AWS::FIS::ExperimentTemplate', 3);
    });

    test('All FIS templates use the Lambda invocation-error action only', () => {
        const templates = template.findResources('AWS::FIS::ExperimentTemplate');
        Object.values(templates).forEach((t: any) => {
            const actions = t.Properties.Actions;
            Object.values(actions).forEach((action: any) => {
                expect(action.ActionId).toBe('aws:lambda:invocation-error');
            });
        });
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
