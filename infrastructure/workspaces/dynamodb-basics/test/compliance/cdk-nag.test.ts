import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
import { buildStack, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions). The default (AWS owned key, fine-grained grant), the customer managed key and the
 * `grantReadWriteData` variants are checked, because each changes the IAM policy.
 */
describe.each([
    ['default', testParams(), false],
    ['customer managed key', testParams({ encryption: 'customerManaged', contributorInsights: true }), false],
    ['grantReadWriteData', testParams({ grantMode: 'readWriteData' }), true],
    ['grantReadWriteData + customer managed key', testParams({ grantMode: 'readWriteData', encryption: 'customerManaged' }), true],
])('CDK Nag AwsSolutions Pack (%s)', (_name, envParams, readWriteData) => {
    const app = new cdk.App();
    const stack = buildStack(envParams, app);
    applySuppressions(stack, readWriteData);
    cdk.Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    test('no unsuppressed Warnings', () => {
        const warnings = Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('AwsSolutions-.*'));
        warnings.forEach((w) => console.log(w.id, JSON.stringify(w.entry.data)));
        expect(warnings).toHaveLength(0);
    });

    test('no unsuppressed Errors', () => {
        const errors = Annotations.fromStack(stack).findError('*', Match.stringLikeRegexp('AwsSolutions-.*'));
        errors.forEach((e) => console.log(e.id, JSON.stringify(e.entry.data)));
        expect(errors).toHaveLength(0);
    });
});

/** Suppressions with the reason each finding is accepted. */
function applySuppressions(stack: cdk.Stack, readWriteData: boolean): void {
    const policyPath = `/${stack.stackName}/OrdersApi/Role/DefaultPolicy/Resource`;
    if (stack.node.tryFindChild('Orders')?.node.tryFindChild('TableKey')) {
        NagSuppressions.addResourceSuppressionsByPath(stack, policyPath, [
            {
                id: 'AwsSolutions-IAM5',
                reason:
                    'DynamoDB needs kms:GenerateDataKey* and kms:ReEncrypt* on the table key to read and write a table encrypted with a customer managed key; the resource is that one key.',
                appliesTo: ['Action::kms:GenerateDataKey*', 'Action::kms:ReEncrypt*'],
            },
        ]);
    }
    if (readWriteData) {
        NagSuppressions.addResourceSuppressionsByPath(stack, policyPath, [
            {
                id: 'AwsSolutions-IAM5',
                reason: 'grantReadWriteData() grants on `<table>/index/*`; this variant exists to compare it with the fine-grained grant.',
                appliesTo: [{ regex: '/^Resource::<OrdersTable.*\\.Arn>/index/\\*$/g' }],
            },
        ]);
    }
}
