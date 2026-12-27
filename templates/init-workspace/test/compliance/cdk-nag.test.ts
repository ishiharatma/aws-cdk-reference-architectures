import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';

//import { YoutStackName } from 'lib/stacks/your-stack';
import { params } from "parameters/environments";
import '../parameters';

const defaultEnv = {
    account: '123456789012',
    region: 'ap-northeast-1',
};

const projectName = "example";
const envName: Environment = Environment.TEST;
if (!params[envName]) {
  throw new Error(`No parameters found for environment: ${envName}`);
}
const envParams = params[envName];

describe('CDK Nag AwsSolutions Pack', () => {
  let app: cdk.App;
  let stack: YoutStackName;
  let findings: NagFinding[];

  beforeAll(() => {
    app = new cdk.App();

    stack = new YoutStackName(app, `${projectName}-${envName}`, {
      project: projectName,
      environment: envName,
      isAutoDeleteObject: false,
      terminationProtection: false,
      env: defaultEnv,
    });

    // Acknowledge accepted findings (cdk-nag v3: Validations.of(construct).acknowledge via the helper)
    applySuppressions(stack);

    // Run CDK Nag (AwsSolutions) over the construct tree. Call app.synth() first if the stack
    // relies on constructs added during synthesis (CDK Pipelines, aspects).
    findings = nagFindings(app);
  });

  test('No unacknowledged Warnings', () => {
    expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
  });

  test('No unacknowledged Errors', () => {
    expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
  });

});

/**
 * Apply CDK Nag suppressions to the stack
 * 
 * Best Practices:
 * 1. Apply suppressions to specific resource paths whenever possible (addResourceSuppressionsByPath)
 * 2. Minimize stack-wide suppressions (addStackSuppressions)
 * 3. Use appliesTo when there are multiple specific issues with the same resource
 *    (exact finding ids, e.g. 'Action::s3:*'; cdk-nag v3 does not support regular expressions)
 * 4. Provide clear and specific reasons
 */
function applySuppressions(stack: YoutStackName): void {
  const stackName = stack.stackName;
  //console.log(`Applying CDK Nag suppressions to stack: ${stackName}`);
  const pathPrefix = `/${stackName}`;

  // Apply stack-wide suppressions for example buckets that don't require logging
  NagSuppressions.addStackSuppressions(
    stack,
    [
      {
        id: 'AwsSolutions-S1',
        reason: 'These are example S3 buckets for demonstration and do not require server access logging.',
      },
      {
        id: 'AwsSolutions-S10',
        reason: 'These are example S3 buckets for demonstration and SSL is not required.',
      },
    ],
    true,
  );

}
