import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { buildStack, kmsParams, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions) with SSE-SQS and with the KMS customer managed key.
 */
describe.each([
    ['SSE-SQS', testParams()],
    ['SSE-KMS', kmsParams()],
])('CDK Nag AwsSolutions Pack (%s)', (_name, envParams) => {
    const app = new cdk.App();
    const stack = buildStack(envParams, app);
    NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.stackName}/DeadLetterQueue/Resource`, [
        { id: 'AwsSolutions-SQS3', reason: 'This queue is the dead-letter queue of the orders queue; a DLQ of the DLQ adds nothing.' },
    ]);
    const findings = nagFindings(stack);

    test('no unsuppressed Warnings', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
    });

    test('no unsuppressed Errors', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
    });
});
