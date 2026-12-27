import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';

import { BedrockKbRagS3VectorsStack } from 'lib/stacks/bedrock-kb-rag-s3-vectors-stack';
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
  let findings: NagFinding[];

  beforeAll(() => {
    // Execute CDK Nag checks
    app = new cdk.App();

    const stack = new BedrockKbRagS3VectorsStack(app, `${projectName}-${envName}`, {
      project: projectName,
      environment: envName,
      isAutoDeleteObject: false,
      terminationProtection: false,
      env: defaultEnv,
      params: envParams,
    });

    // Apply suppressions (must be applied before running the pack)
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
function applySuppressions(stack: BedrockKbRagS3VectorsStack): void {
  //console.log(`Applying CDK Nag suppressions to stack: ${stackName}`);

  NagSuppressions.addStackSuppressions(
    stack,
    [
      { id: 'AwsSolutions-S1', reason: 'The data bucket holds the source documents of a reference; server access logs would need a second bucket that itself needs logging.' },
      { id: 'AwsSolutions-IAM4', reason: 'AWSLambdaBasicExecutionRole and the S3 auto-delete provider role are AWS-managed policies for Lambda logging.' },
      { id: 'AwsSolutions-IAM5', reason: 'bedrock:RetrieveAndGenerate has no resource-level scope; the object wildcard is the documents of the data bucket, and the foundation-model wildcard is the Regions an inference profile routes to.' },
      { id: 'AwsSolutions-L1', reason: 'Runtime is the latest supported Node.js version at authoring time; the auto-delete provider is managed by CDK.' },
      { id: 'AwsSolutions-APIG1', reason: 'Access logging is enabled on the stage; the rule does not recognise the HTTP API v2 form.' },
      { id: 'AwsSolutions-APIG4', reason: 'The routes use IAM (SigV4) authorization; the rule does not recognise the HTTP API v2 authorizer form.' },
    ],
    true,
  );

}
