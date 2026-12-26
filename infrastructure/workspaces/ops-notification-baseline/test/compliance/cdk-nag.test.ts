import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
import { buildStage, globalStackOf, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions) on both stacks, with every optional rule enabled.
 */
describe('CDK Nag AwsSolutions Pack', () => {
    const app = new cdk.App();
    const stage = buildStage(
        testParams((p) => ({ ...p, securityHubCritical: true, health: { ...p.health, accountNotifications: true } })),
        undefined,
        app,
    );
    const stacks = { home: stage.homeStack, global: globalStackOf(stage) };
    for (const stack of Object.values(stacks)) {
        NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.node.path}/Notification/DeadLetterQueue/Resource`, [
            { id: 'AwsSolutions-SQS3', reason: 'This queue is the dead-letter queue of the EventBridge rule targets; a DLQ of the DLQ adds nothing.' },
        ]);
        cdk.Aspects.of(stack).add(new AwsSolutionsChecks({ verbose: true }));
    }

    test.each(Object.entries(stacks))('no unsuppressed Warnings (%s)', (_name, stack) => {
        const warnings = Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('AwsSolutions-.*'));
        warnings.forEach((w) => console.log(w.id, JSON.stringify(w.entry.data)));
        expect(warnings).toHaveLength(0);
    });

    test.each(Object.entries(stacks))('no unsuppressed Errors (%s)', (_name, stack) => {
        const errors = Annotations.fromStack(stack).findError('*', Match.stringLikeRegexp('AwsSolutions-.*'));
        errors.forEach((e) => console.log(e.id, JSON.stringify(e.entry.data)));
        expect(errors).toHaveLength(0);
    });
});
