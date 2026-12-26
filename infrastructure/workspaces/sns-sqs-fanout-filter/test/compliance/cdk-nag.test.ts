import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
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
    if (envParams.fanout.consumer.enabled) {
        NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.stackName}/ConsumerRole/DefaultPolicy/Resource`, [
            {
                id: 'AwsSolutions-IAM5',
                reason: 'logs:CreateLogStream/PutLogEvents on the function log group ARN; the trailing :* covers its log streams.',
                appliesTo: [{ regex: '/^Resource::<ConsumerLogGroup.*\\.Arn>:\\*$/g' }],
            },
        ]);
    }
    NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.stackName}/PublisherPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'kms:GenerateDataKey* (GenerateDataKey and GenerateDataKeyWithoutPlaintext) on the single fan-out key, limited by kms:ViaService to SNS.',
            appliesTo: ['Action::kms:GenerateDataKey*'],
        },
    ]);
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
