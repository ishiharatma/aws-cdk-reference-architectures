import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
import { buildStack, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions). Both the dev-like default and a production-like variant are checked.
 */
describe.each([
    ['default', testParams()],
    ['production-like', testParams({ retainOnDelete: true, maxAzs: 3, snapshotRetentionDays: 7, maxDataStorageGb: 10 })],
])('CDK Nag AwsSolutions Pack (%s)', (_name, envParams) => {
    const app = new cdk.App();
    const stack = buildStack(envParams, app);
    applySuppressions(stack);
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

/** Every suppression states why. */
function applySuppressions(stack: cdk.Stack): void {
    NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.stackName}/ConsumerFunctionRole/DefaultPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'The Lambda VPC ENI actions (ec2:CreateNetworkInterface / Describe* / DeleteNetworkInterface / Assign|UnassignPrivateIpAddresses) do not support resource-level scoping for the Describe calls; this is the same set as the AWS managed AWSLambdaVPCAccessExecutionRole, kept inline to avoid the managed policy\'s logs:* on "*".',
            appliesTo: ['Resource::*'],
        },
    ]);
}
