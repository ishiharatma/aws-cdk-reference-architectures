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
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/Function/Resource`, [
        {
            id: 'AwsSolutions-L1',
            reason: 'The runtime is pinned to python3.13 on purpose so that the sample code is run on the version it was written for. L1 compares with the newest Python runtime aws-cdk-lib knows (python3.15 in 2.276), which can be newer than what a team has tested; move the runtime forward deliberately.',
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/FailureQueue/Resource`, [
        { id: 'AwsSolutions-SQS3', reason: 'This queue is itself the on-failure destination of the function; a DLQ of the DLQ adds nothing.' },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/AlarmTopic/Resource`, [
        {
            id: 'AwsSolutions-SNS2',
            reason: 'The topic carries only alarm state changes. The AWS managed key (alias/aws/sns) cannot be used by CloudWatch alarms, so encryption needs a customer managed key; that variant is shown in ecs-alb-composite-alarms.',
        },
    ]);
    NagSuppressions.addResourceSuppressionsByPath(stack, `${base}/ExecutionRole/DefaultPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'The resource is the ARN of the function\'s own log group, which CloudFormation returns with a trailing ":*" so that the log streams Lambda creates at run time are covered.',
            appliesTo: ['Resource::<LogGroupF5B46931.Arn>'],
        },
    ]);
}
