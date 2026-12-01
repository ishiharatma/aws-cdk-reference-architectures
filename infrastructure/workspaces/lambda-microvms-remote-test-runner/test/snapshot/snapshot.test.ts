/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template } from 'aws-cdk-lib/assertions';
import { buildStack } from '../helpers/stack';

const countResources = (template: Template): Record<string, number> => {
  const counts: Record<string, number> = {};
  Object.values(template.toJSON().Resources || {}).forEach((resource: any) => {
    counts[resource.Type] = (counts[resource.Type] || 0) + 1;
  });
  return counts;
};

/**
 * The image asset contains every workspace's package.json and the lock file, so its S3 key
 * changes with any dependency change in the repository. It is replaced with a placeholder here;
 * test/unit checks what goes into the asset.
 */
const normalize = (template: Template): unknown =>
  JSON.parse(
    JSON.stringify(template.toJSON()).replace(/[0-9a-f]{64}\.zip/g, '<image-asset>.zip')
  );

describe('LambdaMicrovmsRemoteTestRunnerStack Snapshot', () => {
  const template = Template.fromStack(buildStack());

  test('Complete CloudFormation template snapshot', () => {
    expect(normalize(template)).toMatchSnapshot();
  });

  test('Resource types and counts', () => {
    expect(countResources(template)).toMatchSnapshot();
  });
});
