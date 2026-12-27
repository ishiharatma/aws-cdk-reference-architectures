import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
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
    const findings = nagFindings(stack);

    test('no unsuppressed Warnings', () => {
        const warnings = findings.filter((f) => f.severity === 'warning');
        expect(formatNagFindings(warnings)).toBe('');
    });

    test('no unsuppressed Errors', () => {
        const errors = findings.filter((f) => f.severity === 'error');
        expect(formatNagFindings(errors)).toBe('');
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
