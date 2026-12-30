import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { LogCentralization } from 'lib/constructs/log-centralization';
import { SessionLogBucket } from 'lib/constructs/session-log-bucket';
import { sessionLogBucketName } from 'lib/naming';
import { SessionLogsParams } from 'lib/types';

/** Properties for {@link LogArchiveStack}. */
export interface LogArchiveStackProps extends cdk.StackProps {
  readonly project: string;
  readonly environment: Environment;
  readonly params: SessionLogsParams;
  readonly isAutoDeleteObject: boolean;
}

/** Log Archive account: the destinations of the session logs. */
export class LogArchiveStack extends cdk.Stack {
  /**
   * Creates the destination of each enabled delivery method.
   *
   * @param scope - parent construct
   * @param id - construct ID
   * @param props - stack properties
   */
  constructor(scope: Construct, id: string, props: LogArchiveStackProps) {
    super(scope, id, props);
    const { params, project, environment } = props;

    if (params.s3) {
      const { bucket } = new SessionLogBucket(this, 'SessionLogBucket', {
        bucketName: sessionLogBucketName(project, environment, params.logArchiveAccountId),
        organizationId: params.organizationId,
        params: params.s3,
        isAutoDeleteObject: props.isAutoDeleteObject,
      });
      new cdk.CfnOutput(this, 'SessionLogBucketName', { value: bucket.bucketName });
    }

    if (params.cloudWatchLogs) {
      const ruleName = `${project}-${environment}-ssm-session-logs`;
      const { logGroup } = new LogCentralization(this, 'LogCentralization', {
        ruleName,
        organizationId: params.organizationId,
        sourceRegions: params.targets.regions,
        params: params.cloudWatchLogs,
        removalPolicy: props.isAutoDeleteObject ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
      });
      new cdk.CfnOutput(this, 'CentralLogGroupName', { value: logGroup.logGroupName });
      new cdk.CfnOutput(this, 'CentralizationRuleName', { value: ruleName });
    }
  }
}
