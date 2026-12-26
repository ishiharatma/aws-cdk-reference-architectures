import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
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
