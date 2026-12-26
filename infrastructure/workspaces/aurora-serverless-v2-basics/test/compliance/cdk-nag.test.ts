import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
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
