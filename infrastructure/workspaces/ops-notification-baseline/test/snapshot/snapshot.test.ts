/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template } from 'aws-cdk-lib/assertions';
import { buildStage, globalStackOf } from 'test/helpers';

/**
 * Snapshot test: detects unintended changes in the whole templates.
 * Detailed values are checked by the unit tests (test/unit/).
 */
describe('OpsNotificationBaseline Snapshot', () => {
    const stage = buildStage();
    const stacks = { home: stage.homeStack, global: globalStackOf(stage) };

    test.each(Object.entries(stacks))('Complete CloudFormation template snapshot (%s)', (_name, stack) => {
        expect(Template.fromStack(stack).toJSON()).toMatchSnapshot();
    });

    test.each(Object.entries(stacks))('Resource types and counts (%s)', (_name, stack) => {
        const counts: Record<string, number> = {};
        Object.values(Template.fromStack(stack).toJSON().Resources || {}).forEach((resource: any) => {
            counts[resource.Type] = (counts[resource.Type] || 0) + 1;
        });
        expect(counts).toMatchSnapshot();
    });
});
