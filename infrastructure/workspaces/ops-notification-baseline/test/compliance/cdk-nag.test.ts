import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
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
    }
    const findings = Object.fromEntries(Object.entries(stacks).map(([name, stack]) => [name, nagFindings(stack)]));

    test.each(Object.keys(stacks))('no unsuppressed Warnings (%s)', (name) => {
        const warnings = findings[name].filter((f) => f.severity === 'warning');
        expect(formatNagFindings(warnings)).toBe('');
    });

    test.each(Object.keys(stacks))('no unsuppressed Errors (%s)', (name) => {
        const errors = findings[name].filter((f) => f.severity === 'error');
        expect(formatNagFindings(errors)).toBe('');
    });
});
