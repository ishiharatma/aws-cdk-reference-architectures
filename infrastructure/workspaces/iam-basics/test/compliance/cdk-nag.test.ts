import * as cdk from "aws-cdk-lib";
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from "@common/helpers/cdk-nag";
import { IamBasicsStack } from "lib/stacks/iam-basics-stack";
import { Environment } from "@common/parameters/environments";

const defaultEnv = {
  account: "123456789012",
  region: "ap-northeast-1",
};

const projectName = "example";
const envName: Environment = Environment.TEST;

describe("CDK Nag AwsSolutions Pack", () => {
  let app: cdk.App;
  let stack: IamBasicsStack;
  let findings: NagFinding[];

  beforeAll(() => {
    // Execute CDK Nag checks
    app = new cdk.App();

    stack = new IamBasicsStack(app, `${projectName}-${envName}`, {
      project: projectName,
      environment: envName,
      isAutoDeleteObject: false,
      terminationProtection: false,
      env: defaultEnv,
    });

    // Apply suppressions (must be applied before running the pack)
    applySuppressions(stack);

    // Run CDK Nag
    findings = nagFindings(stack);
  });

  test("No unsuppressed Warnings", () => {
    const warnings = findings.filter((f) => f.severity === "warning");
    expect(formatNagFindings(warnings)).toBe("");
  });

  test("No unsuppressed Errors", () => {
    const errors = findings.filter((f) => f.severity === "error");
    expect(formatNagFindings(errors)).toBe("");
  });

  test("IAM resources comply with AWS Solutions checks", () => {
    // Verify that IAM resources are created
    expect(stack).toBeDefined();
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
function applySuppressions(stack: IamBasicsStack): void {
  const stackName = stack.stackName;
  console.log(`Applying CDK Nag suppressions to stack: ${stackName}`);

  // ========================================
  // UserWithPassword Construct Suppressions
  // ========================================

  // Suppress SMG4 for PasswordSecrets
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${stackName}/UserWithPassword/PasswordSecrets/Resource`,
    [
      {
        id: "AwsSolutions-SMG4",
        reason: "Auto-rotation not configured for user password secrets in demo environment.",
      },
    ],
    true,
  );

  // Suppress IAM4 for SecretsPasswordUser (AWS Managed Policies)
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${stackName}/UserWithPassword/SecretsPasswordUser/Resource`,
    [
      {
        id: "AwsSolutions-IAM4",
        reason: "IAMUserChangePassword and ReadOnlyAccess are AWS managed policies used for demonstration purposes.",
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/IAMUserChangePassword',
          'Policy::arn:<AWS::Partition>:iam::aws:policy/ReadOnlyAccess',
        ],
      },
    ],
    true,
  );

  // Suppress IAM5 for SecretsPasswordUser DefaultPolicy (Wildcard permissions)
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${stackName}/UserWithPassword/SecretsPasswordUser/DefaultPolicy/Resource`,
    [
      {
        id: "AwsSolutions-IAM5",
        reason: "Wildcard permissions required for S3 bucket listing and Secrets Manager read access in demo.",
        appliesTo: [
          'Resource::arn:aws:s3:::*',
          'Resource::*',
        ],
      },
    ],
    true,
  );

  // ========================================
  // UserGroup Construct Suppressions
  // ========================================

  // Suppress SMG4 for PasswordSecrets
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${stackName}/UserGroup/PasswordSecrets/Resource`,
    [
      {
        id: "AwsSolutions-SMG4",
        reason: "Auto-rotation not configured for user password secrets in demo environment.",
      },
    ],
    true,
  );

  // Suppress IAM4 for User (AWS Managed Policy: IAMUserChangePassword)
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${stackName}/UserGroup/User/Resource`,
    [
      {
        id: "AwsSolutions-IAM4",
        reason: "IAMUserChangePassword is an AWS managed policy used for demonstration purposes.",
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/IAMUserChangePassword',
        ],
      },
    ],
    true,
  );

  // Suppress IAM4 for IamGroup (AWS Managed Policy: ReadOnlyAccess)
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${stackName}/UserGroup/IamGroup/Resource`,
    [
      {
        id: "AwsSolutions-IAM4",
        reason: "ReadOnlyAccess is an AWS managed policy used for demonstration purposes.",
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/ReadOnlyAccess',
        ],
      },
    ],
    true,
  );

  // ========================================
  // SwitchRoleUser Construct Suppressions
  // ========================================

  // Suppress SMG4 for PasswordSecrets
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${stackName}/SwitchRoleUser/PasswordSecrets/Resource`,
    [
      {
        id: "AwsSolutions-SMG4",
        reason: "Auto-rotation not configured for user password secrets in demo environment.",
      },
    ],
    true,
  );

  // Suppress IAM4 for User (AWS Managed Policy: IAMUserChangePassword)
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${stackName}/SwitchRoleUser/User/Resource`,
    [
      {
        id: "AwsSolutions-IAM4",
        reason: "IAMUserChangePassword is an AWS managed policy used for demonstration purposes.",
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/IAMUserChangePassword',
        ],
      },
    ],
    true,
  );

  // Suppress IAM4 for ReadOnlyRole (AWS Managed Policy: ReadOnlyAccess)
  NagSuppressions.addResourceSuppressionsByPath(
    stack,
    `${stackName}/SwitchRoleUser/ReadOnlyRole/Resource`,
    [
      {
        id: "AwsSolutions-IAM4",
        reason: "ReadOnlyAccess is an AWS managed policy used for switch role demonstration.",
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/ReadOnlyAccess',
        ],
      },
    ],
    true,
  );

}