import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';

import { VpcCDKDefaultStack } from 'lib/stacks/vpc-cdkdefault-stack';
import { VpcBasicsStack } from 'lib/stacks/vpc-basics-stack';

const defaultEnv = {
    account: '123456789012',
    region: 'ap-northeast-1',
};

const projectName = "example";
const envName: Environment = Environment.TEST;

describe('CDK Nag AwsSolutions Pack', () => {
  let app: cdk.App;
  let vpcCDKDefaultStack: VpcCDKDefaultStack;
  let vpcBasicsStack: VpcBasicsStack;
  let findingsByStack: Map<cdk.Stack, NagFinding[]>;

  /** Unacknowledged findings of the given severity in one stack, formatted for the failure message. */
  const findingsOf = (stack: cdk.Stack, severity: 'warning' | 'error'): string =>
    formatNagFindings((findingsByStack.get(stack) ?? []).filter((f) => f.severity === severity));

  beforeAll(() => {
    // Execute CDK Nag checks
    app = new cdk.App();

    // Add tags before creating stacks
    cdk.Tags.of(app).add('Project', projectName);
    cdk.Tags.of(app).add('Environment', envName);

    vpcCDKDefaultStack = new VpcCDKDefaultStack(app, `${projectName}-${envName}-cdkdefault`, {
      project: projectName,
      environment: envName,
      isAutoDeleteObject: false,
      terminationProtection: false,
      env: defaultEnv,
    });
    vpcBasicsStack = new VpcBasicsStack(app, `${projectName}-${envName}-vpcbasics`, {
      project: projectName,
      environment: envName,
      isAutoDeleteObject: false,
      terminationProtection: false,
      env: defaultEnv,
    });

    // Apply suppressions (acknowledgments must exist before the pack runs)
    applySuppressionsCDKDefaultStack(vpcCDKDefaultStack);
    applySuppressionsVpcsBasicsStack(vpcBasicsStack);
    
    // Run CDK Nag on each stack
    findingsByStack = new Map<cdk.Stack, NagFinding[]>([
      [vpcCDKDefaultStack, nagFindings(vpcCDKDefaultStack)],
      [vpcBasicsStack, nagFindings(vpcBasicsStack)],
    ]);
  });

  test('No unsuppressed Warnings cdkDefaultStack', () => {
    expect(findingsOf(vpcCDKDefaultStack, 'warning')).toBe('');
  });

  test('No unsuppressed Errors cdkDefaultStack', () => {
    expect(findingsOf(vpcCDKDefaultStack, 'error')).toBe('');
  });

  test('No unsuppressed Warnings vpcBasicsStack', () => {
    expect(findingsOf(vpcBasicsStack, 'warning')).toBe('');
  });

  test('No unsuppressed Errors vpcBasicsStack', () => {
    expect(findingsOf(vpcBasicsStack, 'error')).toBe('');
  });

});

/**
 * Apply CDK Nag suppressions to the stack
 * 
 * Best Practices:
 * 1. Apply suppressions to specific resource paths whenever possible (addResourceSuppressionsByPath)
 * 2. Minimize stack-wide suppressions (addStackSuppressions)
 * 3. Use appliesTo when there are multiple specific issues with the same resource
 * 4. Provide clear and specific reasons
 */
function applySuppressionsCDKDefaultStack(stack: VpcCDKDefaultStack): void {
  const stackName = stack.stackName;
  console.log(`Applying CDK Nag suppressions to stack: ${stackName}`);
  const pathPrefix = `/${stackName}`;

  // Suppress VPC Flow Log requirement for basic VPC example
  // This is a basic example VPC without Flow Logs enabled
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${pathPrefix}/CDKDefault/Resource`,
    [
      {
        id: 'AwsSolutions-VPC7',
        reason: 'This is a basic VPC example without Flow Logs enabled. Flow Logs should be enabled in production environments.',
      },
    ]
  );
}

/** Adds the cdk-nag suppressions that this example VPC stack intentionally needs. */
function applySuppressionsVpcsBasicsStack(stack: VpcBasicsStack): void {
  const stackName = stack.stackName;
  console.log(`Applying CDK Nag suppressions to stack: ${stackName}`);
  const pathPrefix = `/${stackName}`;

  //
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${pathPrefix}/FlowLogBucket/Resource`,
    [
      {
        id: 'AwsSolutions-S1',
        reason: 'This is an example S3 bucket for VPC Flow Logs demonstration and does not require server access logging.',
      },
    ]
  );

  // Suppress EC23 validation failure for SSM Endpoint security groups
  // This is a known issue with CDK Nag when VPC CIDR is retrieved via Fn::GetAtt
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${pathPrefix}/CustomVPC/SSMEndpoint/SecurityGroup/Resource`,
    [
      {
        // cdk-nag v3 reports a rule that cannot evaluate a token under the rule id itself (v2: CdkNagValidationFailure).
        id: 'AwsSolutions-EC23',
        reason: 'CdkNagValidationFailure for AwsSolutions-EC23 is expected when VPC CIDR block is referenced via intrinsic function. The security group configuration is valid.',
      },
    ]
  );

  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${pathPrefix}/CustomVPC/SSMMessagesEndpoint/SecurityGroup/Resource`,
    [
      {
        // cdk-nag v3 reports a rule that cannot evaluate a token under the rule id itself (v2: CdkNagValidationFailure).
        id: 'AwsSolutions-EC23',
        reason: 'CdkNagValidationFailure for AwsSolutions-EC23 is expected when VPC CIDR block is referenced via intrinsic function. The security group configuration is valid.',
      },
    ]
  );
}
