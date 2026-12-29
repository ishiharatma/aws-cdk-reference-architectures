/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template } from 'aws-cdk-lib/assertions';
import { RegionalNatEipMode } from 'parameters/environments';
import { buildStack } from '../helpers/stack';

const countResources = (template: Template): Record<string, number> => {
  const counts: Record<string, number> = {};
  Object.values(template.toJSON().Resources || {}).forEach((resource: any) => {
    counts[resource.Type] = (counts[resource.Type] || 0) + 1;
  });
  return counts;
};

/** Asset hashes of the custom resource handlers change with CDK releases; mask them. */
const maskAssets = (template: Template): unknown =>
  JSON.parse(JSON.stringify(template.toJSON()).replace(/[0-9a-f]{64}\.zip/g, 'ASSET.zip'));

/**
 * AWS CDK Snapshot Test Suite
 *
 * 1. Detect unintended changes across the whole CloudFormation template
 * 2. Track changes in the number of resources
 *
 * One snapshot per EIP mode. Detailed property assertions live in test/unit/.
 */
describe.each<RegionalNatEipMode>(['auto', 'fixedEip', 'perAzEips'])(
  'VpcRegionalNatGatewayStack Snapshot (%s)',
  (eipMode) => {
    const template = Template.fromStack(buildStack({ nat: { eipMode } }));

    test('Complete CloudFormation template snapshot', () => {
      expect(maskAssets(template)).toMatchSnapshot();
    });

    test('Resource types and counts', () => {
      expect(countResources(template)).toMatchSnapshot();
    });
  }
);
