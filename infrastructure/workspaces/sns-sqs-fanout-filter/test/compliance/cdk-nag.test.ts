import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { buildStack, fifoParams, newApp, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions) with a standard topic and with a FIFO topic.
 */
describe.each([
    ['STANDARD', testParams()],
    ['FIFO', fifoParams()],
])('CDK Nag AwsSolutions Pack (%s)', (_name, envParams) => {
    const app: cdk.App = newApp();
    const stack = buildStack(envParams, app);
    for (const dlq of ['SubscriptionDlq', 'OrdersDlq', 'HighValueDlq', 'AuditDlq']) {
        NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.stackName}/${dlq}/Resource`, [
            { id: 'AwsSolutions-SQS3', reason: 'This queue is itself a dead-letter queue; a DLQ of the DLQ adds nothing.' },
        ]);
    }
    // ConsumerRole/DefaultPolicy needs no acknowledgment: logGroup.grants.write() puts the plain log group ARN
    // (Fn::GetAtt <ConsumerLogGroup>.Arn) in the policy, which contains no wildcard, so AwsSolutions-IAM5 reports
    // nothing for it. (The v2 test had a regex appliesTo for `Resource::<ConsumerLogGroup...Arn>:*`, which matched
    // no finding.)
    NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.stackName}/PublisherPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'kms:GenerateDataKey* (GenerateDataKey and GenerateDataKeyWithoutPlaintext) on the single fan-out key, limited by kms:ViaService to SNS.',
            appliesTo: ['Action::kms:GenerateDataKey*'],
        },
    ]);
    const findings = nagFindings(stack);

    test('no unsuppressed Warnings', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
    });

    test('no unsuppressed Errors', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
    });
});
