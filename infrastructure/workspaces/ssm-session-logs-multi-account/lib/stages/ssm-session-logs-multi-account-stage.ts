import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { DistributionStack } from 'lib/stacks/distribution-stack';
import { LogArchiveStack } from 'lib/stacks/log-archive-stack';
import { OrganizationSetupStack } from 'lib/stacks/organization-setup-stack';
import { SessionLogsParams } from 'lib/types';
import { validateSessionLogsParams } from 'lib/validate-params';

/** Properties for {@link SsmSessionLogsMultiAccountStage}. */
export interface StageProps extends cdk.StageProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
  readonly terminationProtection: boolean;
  /** Home Region: the bucket, the central log group and the StackSet are created here. */
  readonly region: string;
  readonly params: SessionLogsParams;
}

/**
 * Two accounts in one deployment, always in this order:
 *
 * 1. OrganizationSetup (management account): service-linked role, only for CloudWatch Logs delivery
 * 2. LogArchive (Log Archive account): bucket and policy, central log group and centralization rule
 * 3. Distribution (management account): StackSet for the member accounts
 *
 * The destinations come first because the centralization rule copies only events that arrive after it exists.
 */
export class SsmSessionLogsMultiAccountStage extends cdk.Stage {
  /** Service-linked role in the management account. Only with CloudWatch Logs delivery. */
  public readonly organizationSetupStack?: OrganizationSetupStack;
  /** Log destinations. */
  public readonly logArchiveStack: LogArchiveStack;
  /** StackSet. */
  public readonly distributionStack: DistributionStack;

  /**
   * Creates the stacks and their deployment order.
   *
   * @param scope - parent construct
   * @param id - construct ID
   * @param props - stage properties
   */
  constructor(scope: Construct, id: string, props: StageProps) {
    super(scope, id, props);
    const { project, environment, params, region, terminationProtection } = props;
    validateSessionLogsParams(params);

    const prefix = `${project}-${environment}-ssm-session-logs`;
    const management: cdk.Environment = { account: params.managementAccountId, region };
    const logArchive: cdk.Environment = { account: params.logArchiveAccountId, region };

    this.logArchiveStack = new LogArchiveStack(this, 'LogArchive', {
      stackName: `${prefix}-log-archive`,
      description: 'Destinations of the Session Manager logs of the organization',
      env: logArchive,
      terminationProtection,
      project,
      environment,
      params,
      isAutoDeleteObject: props.isAutoDeleteObject,
    });

    if (params.cloudWatchLogs?.createManagementServiceLinkedRole) {
      this.organizationSetupStack = new OrganizationSetupStack(this, 'OrganizationSetup', {
        stackName: `${prefix}-organization-setup`,
        description: 'Service-linked role for CloudWatch Logs centralization',
        env: management,
        terminationProtection,
      });
      this.logArchiveStack.addStackDependency(this.organizationSetupStack);
    }

    this.distributionStack = new DistributionStack(this, 'Distribution', {
      stackName: `${prefix}-distribution`,
      description: 'Distributes the Session Manager preferences to the member accounts',
      env: management,
      terminationProtection,
      project,
      environment,
      params,
    });
    this.distributionStack.addStackDependency(this.logArchiveStack);
  }
}
