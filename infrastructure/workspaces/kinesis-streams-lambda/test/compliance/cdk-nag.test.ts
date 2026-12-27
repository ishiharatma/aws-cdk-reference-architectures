import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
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
