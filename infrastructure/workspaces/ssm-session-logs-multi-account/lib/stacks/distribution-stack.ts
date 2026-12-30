import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { sessionLogBucketName } from 'lib/naming';
import { renderMemberTemplate } from 'lib/render-member-template';
import { SessionLogsParams } from 'lib/types';

/** Properties for {@link DistributionStack}. */
export interface DistributionStackProps extends cdk.StackProps {
  readonly project: string;
  readonly environment: Environment;
  readonly params: SessionLogsParams;
}

/** Management account: distributes the Session Manager preferences with a service-managed StackSet. */
export class DistributionStack extends cdk.Stack {
  /**
   * Creates the StackSet.
   *
   * @param scope - parent construct
   * @param id - construct ID
   * @param props - stack properties
   */
  constructor(scope: Construct, id: string, props: DistributionStackProps) {
    super(scope, id, props);
    const { params, project, environment } = props;
    const name = `${project}-${environment}-ssm-session-logs`;

    const stackSet = new cdk.CfnStackSet(this, 'MemberAccounts', {
      stackSetName: name,
      description: 'Session Manager preferences that send the session logs to the Log Archive account',
      permissionModel: 'SERVICE_MANAGED',
      callAs: 'SELF',
      capabilities: ['CAPABILITY_NAMED_IAM'],
      autoDeployment: {
        enabled: params.targets.autoDeployment,
        ...(params.targets.autoDeployment ? { retainStacksOnAccountRemoval: false } : {}),
      },
      managedExecution: { Active: true },
      operationPreferences: {
        // An account that already has the preferences document fails: stop and show it instead of skipping it
        failureToleranceCount: 0,
        maxConcurrentPercentage: 25,
        // The default mode would lower the concurrency to one account because of the tolerance of 0
        concurrencyMode: 'SOFT_FAILURE_TOLERANCE',
        regionConcurrencyType: 'PARALLEL',
      },
      stackInstancesGroup: [{ deploymentTargets: deploymentTargets(params), regions: params.targets.regions }],
      templateBody: renderMemberTemplate({
        description: 'Session Manager preferences: central session logging',
        policyNamePrefix: name,
        session: params.session,
        bucketName: params.s3 && sessionLogBucketName(project, environment, params.logArchiveAccountId),
        logGroup: params.cloudWatchLogs && {
          name: params.cloudWatchLogs.logGroupName,
          retentionDays: params.cloudWatchLogs.sourceRetentionDays,
        },
      }),
    });

    new cdk.CfnOutput(this, 'StackSetId', { value: stackSet.attrStackSetId });
    new cdk.CfnOutput(this, 'InstancePolicyName', { value: `${name}-<region>` });
  }
}

/** Builds the account filter for the StackSet. */
function deploymentTargets(params: SessionLogsParams): cdk.CfnStackSet.DeploymentTargetsProperty {
  const { organizationalUnitIds, accountIds } = params.targets;
  if (accountIds) {
    return { organizationalUnitIds, accounts: accountIds, accountFilterType: 'INTERSECTION' };
  }
  if (params.cloudWatchLogs) {
    // The central log group has the same name as the source log groups, so the stack would fail there
    return { organizationalUnitIds, accounts: [params.logArchiveAccountId], accountFilterType: 'DIFFERENCE' };
  }
  return { organizationalUnitIds };
}
