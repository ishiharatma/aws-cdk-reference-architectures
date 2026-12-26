/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template } from 'aws-cdk-lib/assertions';
import { buildStacks } from 'test/helpers';

/**
 * Snapshot test: detects unintended changes in the whole templates.
 * Detailed values are checked by the unit tests (test/unit/).
 */
describe('S3ReplicationLifecycle Snapshot', () => {
    const { source, destination } = buildStacks();

    describe.each([
        ['Source', Template.fromStack(source)],
        ['Destination', Template.fromStack(destination)],
    ])('%s stack', (_name, template) => {
        test('Complete CloudFormation template snapshot', () => {
            expect(template.toJSON()).toMatchSnapshot();
        });

        test('Resource types and counts', () => {
            const counts: Record<string, number> = {};
            Object.values(template.toJSON().Resources || {}).forEach((resource: any) => {
                counts[resource.Type] = (counts[resource.Type] || 0) + 1;
            });
            expect(counts).toMatchSnapshot();
        });
    });
});
