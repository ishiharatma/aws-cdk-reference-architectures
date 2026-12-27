import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { buildStack } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions).
 */
describe('CDK Nag AwsSolutions Pack', () => {
    const app = new cdk.App();
    const stack = buildStack(undefined, app);
    applySuppressions(stack);
    const findings = nagFindings(stack);

    test('no unsuppressed Warnings', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
    });

    test('no unsuppressed Errors', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
    });
});

/**
 * Suppressions, each with the reason it is accepted in this pattern.
 */
function applySuppressions(stack: cdk.Stack): void {
    const base = `/${stack.stackName}`;
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/ExecutionRole/DefaultPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'The resource is the ARN of the function\'s own log group, which CloudFormation returns with a trailing ":*" so that the log streams Lambda creates at run time are covered.',
            appliesTo: ['Resource::<LogGroupF5B46931.Arn>'],
        },
    ]);
}
