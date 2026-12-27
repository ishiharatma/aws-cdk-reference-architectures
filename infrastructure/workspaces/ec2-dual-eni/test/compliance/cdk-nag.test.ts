import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { Ec2DualEniStack } from 'lib/stacks/ec2-dual-eni-stack';
import { params } from 'parameters/environments';
import '../parameters';

const defaultEnv = { account: '123456789012', region: 'ap-northeast-1' };
const projectName = 'example';
const envName: Environment = Environment.TEST;

const testParams = params[envName];
if (!testParams) throw new Error(`No parameters found for environment: ${envName}`);
// Narrowed to EnvParams, so the helper functions below can use it directly.
const envParams = testParams;

/** Suppresses the cdk-nag findings that this single-instance reference pattern accepts on purpose. */
function applySuppressions(stack: cdk.Stack) {
  NagSuppressions.addStackSuppressions(stack, [
    {
      id: 'AwsSolutions-EC28',
      reason: 'Detailed monitoring is not required for this reference pattern.',
    },
    {
      id: 'AwsSolutions-EC29',
      reason: 'Auto Scaling is not part of this single-instance reference pattern.',
    },
    {
      id: 'AwsSolutions-IAM4',
      reason: 'AmazonSSMManagedInstanceCore is an AWS-managed policy used intentionally for SSM access.',
    },
    {
      id: 'AwsSolutions-VPC7',
      reason: 'VPC Flow Logs are omitted from this single-instance dual-ENI reference pattern to keep it minimal; enable them in production.',
    },
  ]);
}

describe('CDK Nag AwsSolutions Pack', () => {
  let findings: NagFinding[];

  beforeAll(() => {
    const app = new cdk.App();

    const stack = new Ec2DualEniStack(app, `${projectName}-${envName}`, {
      project: projectName,
      environment: envName,
      isAutoDeleteObject: false,
      terminationProtection: false,
      env: defaultEnv,
      envParams,
      managementAllowedCidrs: ['203.0.113.0/24'],
      webAllowedCidrs: ['192.0.2.1/32'],
    });

    applySuppressions(stack);

    findings = nagFindings(stack);
  });

  test('no unsuppressed warnings', () => {
    expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
  });

  test('no unsuppressed errors', () => {
    expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
  });
});
