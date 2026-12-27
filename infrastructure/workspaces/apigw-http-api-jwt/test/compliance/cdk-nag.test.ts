import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { buildStack } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions).
 */
describe('CDK Nag AwsSolutions Pack', () => {
    const app = new cdk.App();
    const stack = buildStack(undefined, app);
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

/**
 * Suppressions, each with the reason it is accepted in this pattern.
 */
function applySuppressions(stack: cdk.Stack): void {
    const base = `/${stack.stackName}`;
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/HttpApi/GET--health/Resource`, [
        {
            id: 'AwsSolutions-APIG4',
            reason: 'GET /health is the one intentionally public route (load balancer / uptime checks). It returns a constant body, reads no data, and is opted out explicitly with HttpNoneAuthorizer while every other route inherits the JWT authorizer.',
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/UserPool/Resource`, [
        {
            id: 'AwsSolutions-COG2',
            reason: 'MFA is OPTIONAL (TOTP only, no SMS) so that the sample can be tried with a test user created by admin commands. Set mfa to REQUIRED for production users; nothing else in the pattern changes.',
        },
        {
            id: 'AwsSolutions-COG8',
            reason: 'The Essentials feature plan is used to keep the sample cheap. Threat protection (adaptive authentication, compromised-credential checks) needs the Plus plan, which is billed per MAU; enable it for internet-facing production pools.',
        },
    ]);
}
