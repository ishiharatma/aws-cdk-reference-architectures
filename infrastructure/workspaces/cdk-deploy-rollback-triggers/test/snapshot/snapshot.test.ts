/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template } from 'aws-cdk-lib/assertions';
import { FailureMode } from 'lib/canary-settings';
import { buildStage } from '../helpers/stack';

const countResources = (template: Template): Record<string, number> => {
  const counts: Record<string, number> = {};
  Object.values(template.toJSON().Resources || {}).forEach((resource: any) => {
    counts[resource.Type] = (counts[resource.Type] || 0) + 1;
  });
  return counts;
};

/**
 * AWS CDK Snapshot Test Suite
 *
 * 1. Detect unintended changes across the whole CloudFormation template
 * 2. Track changes in the number of resources
 *
 * The alarms stack once; the canary stack once per failure mode. Detailed property assertions
 * live in test/unit/.
 */
describe('RollbackAlarmsStack Snapshot', () => {
  const template = Template.fromStack(buildStage().alarmsStack);

  test('Complete CloudFormation template snapshot', () => {
    expect(template.toJSON()).toMatchSnapshot();
  });

  test('Resource types and counts', () => {
    expect(countResources(template)).toMatchSnapshot();
  });
});

describe.each<FailureMode>(['none', 'error', 'stop'])(
  'CanaryAppStack Snapshot (%s)',
  (failureMode) => {
    const template = Template.fromStack(buildStage({ canary: { failureMode } }).appStack);

    test('Complete CloudFormation template snapshot', () => {
      expect(template.toJSON()).toMatchSnapshot();
    });

    test('Resource types and counts', () => {
      expect(countResources(template)).toMatchSnapshot();
    });
  }
);
