import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { CognitoApigwAuthStack } from 'lib/stacks/cognito-apigw-auth-stack';
import { params } from 'parameters/environments';
import '../parameters';

const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
const envName: Environment = Environment.TEST;
const envParams = params[envName];
if (!envParams) {
  throw new Error(`No parameters found for environment: ${envName}`);
}

describe('CDK Nag AwsSolutions Pack', () => {
  let findings: NagFinding[];

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new CognitoApigwAuthStack(app, 'ExampleCognitoApigwAuth', {
      project: 'example',
      environment: envName,
      isAutoDeleteObject: true,
      env: testEnv,
      params: envParams,
    });
    applySuppressions(stack);
    findings = nagFindings(stack);
  });

  test('no unsuppressed Warnings', () => {
    const warnings = findings.filter((f) => f.severity === 'warning');
    expect(formatNagFindings(warnings)).toBe('');
  });

  test('no unsuppressed Errors', () => {
    const errors = findings.filter((f) => f.severity === 'error');
    expect(formatNagFindings(errors)).toBe('');
  });
});

/** Suppressions are limited to costed features and cross-cutting concerns; each states why. */
function applySuppressions(stack: cdk.Stack): void {
  NagSuppressions.addStackSuppressions(
    stack,
    [
      {
        id: 'AwsSolutions-IAM4',
        reason: 'AWSLambdaBasicExecutionRole and AmazonAPIGatewayPushToCloudWatchLogs are the AWS-recommended logging policies.',
      },
      {
        id: 'AwsSolutions-COG2',
        reason: 'MFA is OPTIONAL (TOTP) so the scripted verification can sign in; make it REQUIRED for real users (README, Security).',
      },
      {
        id: 'AwsSolutions-COG3',
        reason: 'Advanced Security (threat protection) needs the Plus feature plan, a per-MAU charge that is out of scope for this reference.',
      },
      {
        id: 'AwsSolutions-COG8',
        reason: 'The Plus feature plan (threat protection, compromised-credential checks) is billed per monthly active user; out of scope for this reference.',
      },
      {
        id: 'AwsSolutions-APIG3',
        reason: 'A WAFv2 Web ACL has a fixed monthly cost; stage throttling and the authorizer bound abuse here. See README Security.',
      },
    ],
    true,
  );
}
