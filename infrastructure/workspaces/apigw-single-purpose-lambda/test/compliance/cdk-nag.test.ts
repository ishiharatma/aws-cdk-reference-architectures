import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { ApigwSinglePurposeLambdaStack } from 'lib/stacks/apigw-single-purpose-lambda-stack';
import { params } from 'parameters/environments';
import '../parameters';

const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
const projectName = 'example';
const envName: Environment = Environment.TEST;
const envParams = params[envName];
if (!envParams) {
  throw new Error(`No parameters found for environment: ${envName}`);
}

describe('CDK Nag AwsSolutions Pack', () => {
  let stack: ApigwSinglePurposeLambdaStack;
  let findings: NagFinding[];

  beforeAll(() => {
    const app = new cdk.App();
    stack = new ApigwSinglePurposeLambdaStack(app, `${projectName}-${envName}-apigw-single-purpose-lambda`, {
      project: projectName,
      environment: envName,
      isAutoDeleteObject: true,
      env: testEnv,
      params: envParams,
    });

    applySuppressions(stack);

    findings = nagFindings(stack);
  });

  test('no unsuppressed Warnings', () => {
    expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
  });

  test('no unsuppressed Errors', () => {
    expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
  });
});

/**
 * CDK Nag suppressions.
 *
 * The suppressed rules are all authN/Z, WAF, and request-validation concerns
 * that are intentionally out of scope for this reference: it isolates the
 * *Lambda integration style* (one narrowly-scoped function per route). Adding a
 * Cognito/JWT/IAM authorizer, a WAFv2 Web ACL, and model-based request
 * validation is documented in the README as an environment-specific step.
 */
function applySuppressions(stack: cdk.Stack): void {
  NagSuppressions.addStackSuppressions(
    stack,
    [
      {
        id: 'AwsSolutions-L1',
        reason:
          'Function runtimes are intentionally pinned to nodejs22.x (the current Node.js LTS on Lambda) for ' +
          'reproducible builds; they are reviewed and bumped deliberately rather than floating.',
      },
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'AWSLambdaBasicExecutionRole (CloudWatch Logs) and AmazonAPIGatewayPushToCloudWatchLogs are the ' +
          'AWS-recommended managed policies for Lambda and API Gateway logging; scoping them by hand adds no security.',
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'DynamoDB grant*Data helpers add a table/index/* resource so secondary indexes remain reachable; each ' +
          'function is still limited to this single table and to read-only or write-only actions.',
      },
      {
        id: 'AwsSolutions-APIG2',
        reason:
          'Request validation is performed inside each handler; API Gateway model validation would duplicate it ' +
          'for this reference.',
      },
      {
        id: 'AwsSolutions-APIG3',
        reason: 'WAFv2 Web ACL association is environment-specific and layered on separately (see README Security section).',
      },
      {
        id: 'AwsSolutions-APIG4',
        reason: 'Authorization is an orthogonal concern for this pattern comparison; the README shows how to add an authorizer.',
      },
      {
        id: 'AwsSolutions-COG4',
        reason: 'A Cognito user pool authorizer is one of several valid options; authN/Z is intentionally out of scope here.',
      },
    ],
    true,
  );
}
