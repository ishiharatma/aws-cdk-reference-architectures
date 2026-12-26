import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
import { buildStack, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions). Checked with session data encryption on (default) and off, because the key grant
 * and the KMS endpoint depend on it.
 */
describe.each([
    ['default', testParams()],
    ['without session data encryption', testParams((p) => ({ ...p, session: { ...p.session, encryptSessionData: false } }))],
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

/**
 * Every suppression is scoped to one resource and, for IAM findings, to the exact finding (`appliesTo`).
 */
function applySuppressions(stack: cdk.Stack): void {
    const base = `/${stack.stackName}`;
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/Instance/Resource`, [
        { id: 'AwsSolutions-EC28', reason: 'Detailed monitoring is a parameter (detailedMonitoring); the single sample instance uses 5-minute basic monitoring to avoid the per-metric charge.' },
        { id: 'AwsSolutions-EC29', reason: 'Termination protection is a parameter (disableApiTermination); it is off in the sample so that cdk destroy can remove the instance. Turn it on for production.' },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/InstanceRole/Resource`, [
        {
            id: 'AwsSolutions-IAM4',
            reason: 'AmazonSSMManagedInstanceCore is the AWS-maintained minimum for SSM Agent (ssm, ssmmessages, ec2messages); AWS updates it when the agent needs new actions.',
            appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore'],
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/InstanceRole/DefaultPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'Log stream names are chosen per session by SSM Agent, so streams are scoped to the session log group with a wildcard; logs:DescribeLogGroups does not support resource-level permissions and is required for the encryption check.',
            appliesTo: ['Resource::<SessionLogGroupB139EA89.Arn>:log-stream:*', 'Resource::*'],
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/OperatorPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'Session IDs start with the caller user ID and are only known at runtime, so own sessions are matched with ${aws:userid}-*; the Describe* list actions used by the CLI and console do not support resource-level permissions.',
            appliesTo: ['Resource::arn:<AWS::Partition>:ssm:ap-northeast-1:123456789012:session/<aws:userid>-*', 'Resource::*'],
        },
    ]);
}
