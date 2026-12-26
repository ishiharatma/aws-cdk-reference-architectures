/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template } from 'aws-cdk-lib/assertions';
import { buildStack, kmsParams } from 'test/helpers';

/**
 * Snapshot test: detects unintended changes in the whole template.
 * Detailed values are checked by the unit tests (test/unit/).
 */
describe.each([
    ['SSE-SQS', () => buildStack()],
    ['SSE-KMS', () => buildStack(kmsParams())],
])('SqsLambdaDlqRedriveStack Snapshot (%s)', (_name, build) => {
    const template = Template.fromStack(build());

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
