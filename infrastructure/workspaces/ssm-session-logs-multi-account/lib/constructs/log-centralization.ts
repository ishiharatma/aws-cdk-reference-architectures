import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as observabilityadmin from 'aws-cdk-lib/aws-observabilityadmin';
import { Construct } from 'constructs';
import { CloudWatchLogsDeliveryParams } from 'lib/types';

/** Properties for {@link LogCentralization}. */
export interface LogCentralizationProps {
  readonly ruleName: string;
  readonly organizationId: string;
  /** Regions to copy from. */
  readonly sourceRegions: string[];
  readonly params: CloudWatchLogsDeliveryParams;
  readonly removalPolicy: cdk.RemovalPolicy;
}

/**
 * Copies the session log group of every account in the organization to this account.
 * The account must be a delegated administrator for `observabilityadmin.amazonaws.com`.
 */
export class LogCentralization extends Construct {
  /** Central log group that receives the copies. */
  public readonly logGroup: logs.ILogGroup;

  /**
   * Creates the central log group, the service-linked role and the centralization rule.
   *
   * @param scope - parent construct
   * @param id - construct ID
   * @param props - centralization settings
   */
  constructor(scope: Construct, id: string, props: LogCentralizationProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    const { params } = props;

    // CloudWatch creates a missing destination log group itself, but without a retention period.
    this.logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: params.logGroupName,
      retention: params.centralRetentionDays as logs.RetentionDays,
      removalPolicy: props.removalPolicy,
    });

    const rule = new observabilityadmin.CfnOrganizationCentralizationRule(this, 'Rule', {
      ruleName: props.ruleName,
      rule: {
        source: {
          regions: props.sourceRegions,
          // The whole organization, not the StackSet targets: an account that is missing here loses its copies
          // without an error, and the log group name below already limits what is copied.
          scope: `OrganizationId = '${props.organizationId}'`,
          sourceLogsConfiguration: {
            logGroupSelectionCriteria: `LogGroupName = '${params.logGroupName}'`,
            // Keep copying if someone later encrypts a source log group with a customer managed key
            encryptedLogGroupStrategy: 'ALLOW',
          },
        },
        destination: {
          account: stack.account,
          region: stack.region,
          destinationLogsConfiguration: { logsEncryptionConfiguration: { encryptionStrategy: 'AWS_OWNED' } },
        },
      },
    });
    rule.node.addDependency(this.logGroup);

    if (params.createCentralizationServiceLinkedRole) {
      const role = new iam.CfnServiceLinkedRole(this, 'ServiceLinkedRole', {
        awsServiceName: 'logs-centralization.observabilityadmin.amazonaws.com',
      });
      // Shared with every other centralization rule in the account
      role.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      rule.addResourceDependency(role);
    }
  }
}
