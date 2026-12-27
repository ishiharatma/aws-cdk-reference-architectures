import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { buildStack, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions). Both the dev-like default and a production-like variant (reader, deletion protection) are checked.
 */
describe.each([
    ['default', testParams()],
    ['production-like', testParams({ withReader: true, deletionProtection: true, minCapacity: 0.5, backupRetentionDays: 7 })],
])('CDK Nag AwsSolutions Pack (%s)', (_name, envParams) => {
    const app = new cdk.App();
    const stack = buildStack(envParams, app);
    applySuppressions(stack, envParams.aurora.deletionProtection);
    const findings = nagFindings(stack);

    test('no unsuppressed Warnings', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
    });

    test('no unsuppressed Errors', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
    });
});

/** Every suppression states why. */
function applySuppressions(stack: cdk.Stack, deletionProtection: boolean): void {
    const base = `/${stack.stackName}`;
    if (!deletionProtection) {
        NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/Cluster/Resource`, [
            {
                id: 'AwsSolutions-RDS10',
                reason: 'Deletion protection is a per-environment parameter: off in dev / test so the stack can be destroyed, on in production (the production-like case of this test runs without this suppression).',
            },
        ]);
    }
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/Cluster/Secret/Resource`, [
        {
            id: 'AwsSolutions-SMG4',
            reason: 'Rotation needs a rotation function with network access to the database and Secrets Manager; it is the subject of the secrets-rotation-aurora pattern and left out of this basics pattern on purpose.',
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/QueryFunction/Resource`, [
        {
            id: 'AwsSolutions-L1',
            reason: 'python3.14 is the Python runtime used across this repository; cdk-nag flags any runtime older than the newest one aws-cdk-lib knows.',
        },
    ]);
}
