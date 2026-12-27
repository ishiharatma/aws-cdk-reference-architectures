import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';

import { TgwNetworkFirewallInspectionStack } from 'lib/stacks/tgw-network-firewall-inspection-stack';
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
  let findings: NagFinding[];

  beforeAll(() => {
    // Execute CDK Nag checks
    const app = new cdk.App();

    const stack = new TgwNetworkFirewallInspectionStack(app, `${projectName}-${envName}`, {
      project: projectName,
      environment: envName,
      isAutoDeleteObject: false,
      terminationProtection: false,
      env: defaultEnv,
      params: envParams,
    });

    // Apply suppressions (acknowledgments) before running CDK Nag
    applySuppressions(stack);
    
    // Run CDK Nag
    findings = nagFindings(stack);
  });

  test('No unsuppressed Warnings', () => {
    expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
  });

  test('No unsuppressed Errors', () => {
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
 * 4. Provide clear and specific reasons
 */
function applySuppressions(stack: TgwNetworkFirewallInspectionStack): void {
  //console.log(`Applying CDK Nag suppressions to stack: ${stackName}`);

  NagSuppressions.addStackSuppressions(
    stack,
    [
      { id: 'AwsSolutions-IAM4', reason: 'AmazonSSMManagedInstanceCore is the AWS-recommended policy for Session Manager access.' },
      { id: 'AwsSolutions-EC28', reason: 'Detailed monitoring is a per-instance charge; these are short-lived test instances.' },
      { id: 'AwsSolutions-EC29', reason: 'Test instances are disposable and not in an Auto Scaling group; termination protection would block clean-up.' },
      { id: 'AwsSolutions-VPC7', reason: 'The firewall alert and flow logs record the traffic of interest; VPC flow logs would duplicate them at extra cost.' },
    ],
    true,
  );

}
