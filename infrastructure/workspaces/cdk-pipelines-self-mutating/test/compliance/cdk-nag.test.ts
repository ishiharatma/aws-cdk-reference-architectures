import * as cdk from 'aws-cdk-lib';
import { NagFinding, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { RepositoryStack } from 'lib/stacks/repository-stack';
import { params } from 'parameters/environments';
import '../parameters';

const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
const envName: Environment = Environment.TEST;
const envParams = params[envName];
if (!envParams) {
  throw new Error(`No parameters found for environment: ${envName}`);
}

// The pipeline and application stacks (app/) are checked by app/test/nag.test.ts, which also runs in the pipeline's Build stage.
describe('CDK Nag AwsSolutions Pack (repository stack)', () => {
  let findings: NagFinding[];
  let stack: RepositoryStack;

  beforeAll(() => {
    const app = new cdk.App();
    stack = new RepositoryStack(app, 'ExampleTestCdkpRepository', {
      project: 'example',
      environment: envName,
      isAutoDeleteObject: true,
      env: testEnv,
      params: envParams,
    });
    findings = nagFindings(stack);
  });

  test('no unacknowledged Warnings', () => {
    const warnings = findings.filter((f) => f.severity === 'warning');
    expect(formatNagFindings(warnings)).toBe('');
  });

  test('no unacknowledged Errors', () => {
    const errors = findings.filter((f) => f.severity === 'error');
    expect(formatNagFindings(errors)).toBe('');
  });
});
