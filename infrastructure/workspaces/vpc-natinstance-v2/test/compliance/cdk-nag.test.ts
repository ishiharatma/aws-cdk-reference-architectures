import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';

import { VpcNatInstanceV2Stack } from 'lib/stacks/vpc-natinstance-v2-stack';

const defaultEnv = {
    account: '123456789012',
    region: 'ap-northeast-1',
};

const projectName = "example";
const envName: Environment = Environment.TEST;

describe('CDK Nag AwsSolutions Pack', () => {
  let app: cdk.App;
  let stack: VpcNatInstanceV2Stack;
  let findings: NagFinding[];

  beforeAll(() => {
    // Execute CDK Nag checks
    app = new cdk.App();

    stack = new VpcNatInstanceV2Stack(app, `${projectName}-${envName}`, {
      project: projectName,
      environment: envName,
      isAutoDeleteObject: false,
      terminationProtection: false,
      env: defaultEnv,
    });

    // Apply suppressions (acknowledgments must exist before the pack runs)
    applySuppressions(stack);
    
    // Run CDK Nag
    findings = nagFindings(stack);
  });

  test('No unsuppressed Warnings', () => {
    const warnings = findings.filter((f) => f.severity === 'warning');
    expect(formatNagFindings(warnings)).toBe('');
  });

  test('No unsuppressed Errors', () => {
    const errors = findings.filter((f) => f.severity === 'error');
    expect(formatNagFindings(errors)).toBe('');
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
function applySuppressions(stack: VpcNatInstanceV2Stack): void {
  const stackName = stack.stackName;
  console.log(`Applying CDK Nag suppressions to stack: ${stackName}`);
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
      {
        id: 'AwsSolutions-EC26',
        reason: 'NAT Instances are used instead of NAT Gateways as per architecture design.',
      },
      {
        id: 'AwsSolutions-EC28',
        reason: 'NAT Instances are used instead of NAT Gateways as per architecture design.',
      },
      {
        id: 'AwsSolutions-EC29',
        reason: 'NAT Instances require a public IP address to function as intended.',
      },
      {
        id: 'AwsSolutions-IAM4',
        reason: 'NAT instances and the patch maintenance window role require these SSM-managed ' +
          'policies to support Session Manager access and automated patch management.',
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore',
          'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonSSMMaintenanceWindowRole',
        ],
      },
    ],
    true,
  );

  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${pathPrefix}/NatInstanceScheduleRole/Resource`,
    [
      {
        id: 'AwsSolutions-IAM4',
        reason: 'The IAM role requires wildcard permissions for EC2 actions to manage NAT instance states effectively.',
      },
    ]
  );
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${pathPrefix}/VpcNatInstanceV2/NatSecurityGroup/Resource`,
    [
      {
        id: 'AwsSolutions-EC23',
        reason: 'Security group allows all outbound traffic as required for NAT functionality.',
      },
    ]
  );

  // Suppress EC23 validation failure for SSM Endpoint security groups
  // This is a known issue with CDK Nag when VPC CIDR is retrieved via Fn::GetAtt.
  // cdk-nag v3 reports a rule that cannot evaluate a token under the rule id itself (v2: CdkNagValidationFailure).
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${pathPrefix}/VpcNatInstanceV2/SSMEndpoint/SecurityGroup/Resource`,
    [
      {
        id: 'AwsSolutions-EC23',
        reason: 'CdkNagValidationFailure for AwsSolutions-EC23 is expected when VPC CIDR block is referenced via intrinsic function. The security group configuration is valid.',
      },
    ]
  );

  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${pathPrefix}/VpcNatInstanceV2/SSMMessagesEndpoint/SecurityGroup/Resource`,
    [
      {
        id: 'AwsSolutions-EC23',
        reason: 'CdkNagValidationFailure for AwsSolutions-EC23 is expected when VPC CIDR block is referenced via intrinsic function. The security group configuration is valid.',
      },
    ]
  );
}
