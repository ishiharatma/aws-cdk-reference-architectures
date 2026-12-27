import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { allFeaturesParams, buildStack, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions). The default parameters and the variant with the extension layer and an imported
 * SecureString parameter are both checked, because the variant changes the function's policy.
 */
describe.each([
    ['default', testParams()],
    ['all features', allFeaturesParams()],
])('CDK Nag AwsSolutions Pack (%s)', (_name, envParams) => {
    const app = new cdk.App();
    const stack = buildStack(envParams, app);
    NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.stackName}/AppSecret/Resource`, [
        {
            id: 'AwsSolutions-SMG4',
            reason:
                'Rotation needs a rotation function that can change the password in the system that uses it (database, SaaS). ' +
                'This basics pattern has no such system; see the secrets-rotation-aurora pattern for rotation.',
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
