/* eslint-disable @typescript-eslint/no-explicit-any */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Environment } from '@common/parameters/environments';
import { loadCdkContext } from '@common/test-helpers/test-context';
import { AwsEolMonitorDataStack } from 'lib/stacks/aws-eol-monitor-data-stack';
import { AwsEolMonitorApplicationStack } from 'lib/stacks/aws-eol-monitor-application-stack';
import { params } from 'parameters/environments';
import 'test/parameters';

const defaultEnv = { account: '123456789012', region: 'ap-northeast-1' };
const projectName = 'TestProject';
const envName: Environment = Environment.TEST;

if (!params[envName]) {
  throw new Error(`No parameters found for environment: ${envName}`);
}
const envParams = params[envName];
const baseContext = loadCdkContext(path.resolve(__dirname, '../../cdk.json'));

/**
 * Snapshot tests for the data and application stacks.
 * Run `npm run test:snapshot:update` when intentional changes are made.
 * Detailed configuration values are verified in test/unit/.
 */
describe('AWS EOL Monitor Stack Snapshots', () => {
  const app = new cdk.App({ context: baseContext });

  const dataStack = new AwsEolMonitorDataStack(app, 'Data', {
    project: projectName,
    environment: envName,
    env: defaultEnv,
    isAutoDeleteObject: true,
    terminationProtection: false,
  });
  const applicationStack = new AwsEolMonitorApplicationStack(app, 'Application', {
    project: projectName,
    environment: envName,
    env: defaultEnv,
    isAutoDeleteObject: true,
    terminationProtection: false,
    params: envParams,
    table: dataStack.table,
  });
  cdk.Tags.of(app).add('Project', projectName);
  cdk.Tags.of(app).add('Environment', envName);

  const countTypes = (template: Template) => {
    const counts: Record<string, number> = {};
    Object.values(template.toJSON().Resources || {}).forEach((resource: any) => {
      counts[resource.Type] = (counts[resource.Type] || 0) + 1;
    });
    return counts;
  };

  describe.each([
    ['AwsEolMonitorDataStack', dataStack],
    ['AwsEolMonitorApplicationStack', applicationStack],
  ])('%s', (_name, stack) => {
    const template = Template.fromStack(stack);

    test('Complete CloudFormation template snapshot', () => {
      // Asset hashes change with the bundled Lambda code; keep the snapshot stable.
      const normalized = JSON.parse(
        JSON.stringify(template.toJSON()).replace(/[0-9a-f]{64}(\.zip)?/g, 'ASSET_HASH$1')
      );
      expect(normalized).toMatchSnapshot();
    });

    test('Resource types and counts', () => {
      expect(countTypes(template)).toMatchSnapshot();
    });
  });
});
