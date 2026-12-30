import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Environment } from '@common/parameters/environments';
import { MemberAccountStack } from 'lib/stacks/member-account-stack';
import { SsmSessionLogsMultiAccountStage } from 'lib/stages/ssm-session-logs-multi-account-stage';
import { SessionLogsParams } from 'lib/types';
import { testParams } from 'test/parameters';

/** Parts of the StackSet that the tests look into. */
interface StackSetProperties {
  readonly TemplateBody: string;
  readonly StackInstancesGroup: { readonly DeploymentTargets: Record<string, unknown> }[];
}

/** Builds the stage as `bin/` does. */
export function buildStage(params: SessionLogsParams = testParams, isAutoDeleteObject = true): SsmSessionLogsMultiAccountStage {
  return new SsmSessionLogsMultiAccountStage(new cdk.App(), 'Test', {
    project: 'example',
    environment: Environment.TEST,
    region: 'ap-northeast-1',
    terminationProtection: false,
    isAutoDeleteObject,
    params,
  });
}

/** Returns the properties of the StackSet. */
export function stackSetProperties(stage: SsmSessionLogsMultiAccountStage): Record<string, unknown> & StackSetProperties {
  const stackSets = Template.fromStack(stage.distributionStack).findResources('AWS::CloudFormation::StackSet');
  return Object.values(stackSets)[0].Properties;
}

/** Returns the template that the StackSet deploys to the member accounts. */
export function memberTemplate(stage: SsmSessionLogsMultiAccountStage): Template {
  return Template.fromString(stackSetProperties(stage).TemplateBody);
}

/** Builds the member account stack on its own, for the checks that need a construct tree. */
export function buildMemberStack(): MemberAccountStack {
  return new MemberAccountStack(new cdk.App(), 'Member', {
    policyNamePrefix: 'example-test-ssm-session-logs',
    session: testParams.session,
    bucketName: 'example-test-ssm-session-logs-222222222222',
    logGroup: { name: '/ssm/session-logs', retentionDays: 90 },
  });
}
