import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { buildStack, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions). The test parameters enable every optional schedule; the minimal variant checks the
 * stack without the one-time reminder and the universal target.
 */
describe.each([
    ['all schedules', testParams()],
    ['minimal', testParams((p) => ({ ...p, oneTimeReminder: undefined, stopInstances: undefined, notificationEmail: undefined }))],
])('CDK Nag AwsSolutions Pack (%s)', (_name, envParams) => {
    const app = new cdk.App();
    const stack = buildStack(envParams, app);
    applySuppressions(stack);
    const findings = nagFindings(stack);

    test('no unacknowledged Warnings', () => {
        const warnings = findings.filter((f) => f.severity === 'warning');
        expect(formatNagFindings(warnings)).toBe('');
    });

    test('no unacknowledged Errors', () => {
        const errors = findings.filter((f) => f.severity === 'error');
        expect(formatNagFindings(errors)).toBe('');
    });
});

/** Suppressions with a concrete reason for each finding. */
function applySuppressions(stack: cdk.Stack): void {
    const base = `/${stack.stackName}`;
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/JobFunction/Resource`, [
        {
            id: 'AwsSolutions-L1',
            reason: 'Pinned to Python 3.14 deliberately: aws-cdk-lib 2.276 added PYTHON_3_15, which makes this rule flag 3.14. The runtime is bumped after verification, not by a library upgrade.',
        },
    ]);
    // The scheduler roles are generated per target (SchedulerRoleForTarget-<hash>), so these are matched by finding.
    NagSuppressions.addStackSuppressions(stack, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'LambdaInvoke grants lambda:InvokeFunction on the function ARN and on its versions/aliases (<arn>:*); nothing else.',
            appliesTo: ['Resource::<JobFunction6C1CE46C.Arn>:*'],
        },
        {
            id: 'AwsSolutions-IAM5',
            reason: 'kms:GenerateDataKey* on the topic key only (granted by SnsPublish / grantPublish); the wildcard is the action family, not the resource.',
            appliesTo: ['Action::kms:GenerateDataKey*'],
        },
        {
            id: 'AwsSolutions-IAM5',
            reason: 'ec2:StopInstances cannot be scoped by instance ID in advance for every environment; the statement is limited by the aws:ResourceTag condition so only tagged instances can be stopped.',
            appliesTo: ['Resource::arn:<AWS::Partition>:ec2:ap-northeast-1:123456789012:instance/*'],
        },
    ]);
    for (const queue of ['ScheduleDeadLetterQueue', 'JobFailureQueue']) {
        NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/${queue}/Resource`, [
            { id: 'AwsSolutions-SQS3', reason: 'This queue is itself the dead-letter / on-failure queue; a DLQ of the DLQ adds nothing.' },
        ]);
    }
}
