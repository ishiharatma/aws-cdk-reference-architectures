import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
import { buildStack } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions).
 */
describe('CDK Nag AwsSolutions Pack', () => {
    const app = new cdk.App();
    const stack = buildStack(undefined, app);
    applySuppressions(stack);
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

/**
 * Suppressions, each with the reason it is accepted in this pattern.
 */
function applySuppressions(stack: cdk.Stack): void {
    const base = `/${stack.stackName}`;
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/UploadBucket/Resource`, [
        {
            id: 'AwsSolutions-S1',
            reason: 'Every upload is already recorded as an EventBridge "Object Created" event and in the validator logs. Server access logs need a separate log bucket; add one (or CloudTrail S3 data events) when an audit trail of every request is required.',
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/UploadApi/POST--uploads/Resource`, [
        {
            id: 'AwsSolutions-APIG4',
            reason: 'The sample keeps the route open so that it can be tried with curl; it is limited by CORS (browsers only), stage throttling and short-lived, size- and type-limited presigned POSTs. Put a JWT authorizer (Cognito, see cognito-apigw-auth) on the route before real use.',
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/IssueRole/DefaultPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'The issuer creates a new random key per request (uploads/<uuid>), so the key is unknown at deploy time; PutObject is limited to the uploads/ prefix.',
            appliesTo: ['Resource::<UploadBucketD2C1DA78.Arn>/uploads/*'],
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/ValidateRole/DefaultPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'The validator handles whatever key the issuer generated; read/tag/delete is limited to uploads/ and write to accepted/.',
            appliesTo: ['Resource::<UploadBucketD2C1DA78.Arn>/uploads/*', 'Resource::<UploadBucketD2C1DA78.Arn>/accepted/*'],
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/ValidateRuleDlq/Resource`, [
        { id: 'AwsSolutions-SQS3', reason: 'This queue is itself the dead-letter queue of the EventBridge rule target; a DLQ of the DLQ adds nothing.' },
    ]);
}
