import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
import { buildStack, provisionedParams, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions) with on-demand + aws/kinesis and with provisioned + a customer managed key.
 */
describe.each([
    ['on-demand', testParams()],
    ['provisioned', provisionedParams()],
])('CDK Nag AwsSolutions Pack (%s)', (_name, envParams) => {
    const app = new cdk.App();
    const stack = buildStack(envParams, app);
    NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.stackName}/FailureQueue/Resource`, [
        { id: 'AwsSolutions-SQS3', reason: 'This queue is the on-failure destination of the stream consumer; a DLQ of it adds nothing.' },
    ]);
    if (envParams.kinesis.stream.encryption === 'KMS') {
        NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.stackName}/Stream/Resource`, [
            {
                id: 'AwsSolutions-KDS3',
                reason: 'The customer managed key is an explicit opt-in (encryption: KMS) for key-level access control; the default uses aws/kinesis.',
            },
        ]);
    }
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
