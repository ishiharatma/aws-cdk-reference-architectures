import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { SessionParams } from 'lib/types';

/** Session Manager reads its preferences from the document with exactly this name, one per account and Region. */
export const SESSION_PREFERENCES_DOCUMENT_NAME = 'SSM-SessionManagerRunShell';

/** Properties for {@link MemberAccountStack}. */
export interface MemberAccountStackProps extends cdk.StackProps {
  /** Prefix of the managed policy name. The Region is appended. */
  readonly policyNamePrefix: string;
  readonly session: SessionParams;
  /** Bucket in the Log Archive account. Leave it out to disable S3 delivery. */
  readonly bucketName?: string;
  /** Local log group. Leave it out to disable CloudWatch Logs delivery. */
  readonly logGroup?: { readonly name: string; readonly retentionDays: number };
}

/**
 * What the StackSet deploys to every member account and Region. The stack knows neither its account nor its
 * Region, so the template uses the pseudo parameters `AWS::AccountId` and `AWS::Region`.
 */
export class MemberAccountStack extends cdk.Stack {
  /**
   * Creates the preferences document, the log group and the policy for the instance roles.
   *
   * @param scope - parent construct
   * @param id - construct ID
   * @param props - stack properties
   */
  constructor(scope: Construct, id: string, props: MemberAccountStackProps) {
    super(scope, id, props);

    const policy = new iam.ManagedPolicy(this, 'InstancePolicy', {
      // IAM is global: the Region keeps the stacks of one account from using the same name
      managedPolicyName: `${props.policyNamePrefix}-${this.region}`,
      description: 'Attach to EC2 instance roles: lets SSM Agent deliver the Session Manager logs',
    });

    if (props.bucketName) {
      const bucketArn = `arn:${this.partition}:s3:::${props.bucketName}`;
      policy.addStatements(
        new iam.PolicyStatement({
          sid: 'UploadSessionLogs',
          actions: ['s3:PutObject', 's3:PutObjectAcl'],
          resources: [`${bucketArn}/${this.account}/${this.region}/*`],
        }),
        new iam.PolicyStatement({
          sid: 'CheckBucketEncryption',
          actions: ['s3:GetEncryptionConfiguration'],
          resources: [bucketArn],
        }),
      );
    }

    let logGroup: logs.LogGroup | undefined;
    if (props.logGroup) {
      logGroup = new logs.LogGroup(this, 'SessionLogGroup', {
        logGroupName: props.logGroup.name,
        retention: props.logGroup.retentionDays as logs.RetentionDays,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const logGroupArn = `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:${props.logGroup.name}`;
      policy.addStatements(
        new iam.PolicyStatement({
          sid: 'WriteSessionLogs',
          actions: ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
          resources: [logGroupArn, `${logGroupArn}:*`],
        }),
        new iam.PolicyStatement({
          sid: 'FindLogGroup',
          // No resource-level permissions for this action
          actions: ['logs:DescribeLogGroups'],
          resources: ['*'],
        }),
      );
    }

    const document = new ssm.CfnDocument(this, 'SessionPreferences', {
      name: SESSION_PREFERENCES_DOCUMENT_NAME,
      documentType: 'Session',
      documentFormat: 'JSON',
      // A document with a fixed name cannot be replaced
      updateMethod: 'NewVersion',
      content: {
        schemaVersion: '1.0',
        description: 'Session Manager preferences distributed by the organization: central session logging',
        sessionType: 'Standard_Stream',
        inputs: {
          s3BucketName: props.bucketName ?? '',
          s3KeyPrefix: props.bucketName ? `${this.account}/${this.region}` : '',
          s3EncryptionEnabled: true,
          cloudWatchLogGroupName: props.logGroup?.name ?? '',
          // Would demand a customer managed key on the log group. CloudWatch Logs encrypts it at rest anyway.
          cloudWatchEncryptionEnabled: false,
          cloudWatchStreamingEnabled: true,
          kmsKeyId: '',
          runAsEnabled: false,
          runAsDefaultUser: '',
          idleSessionTimeout: String(props.session.idleSessionTimeoutMinutes),
          maxSessionDuration: String(props.session.maxSessionDurationMinutes),
          shellProfile: { linux: props.session.linuxShellProfile ?? '', windows: '' },
        },
      },
    });
    if (logGroup) {
      document.node.addDependency(logGroup);
    }
  }
}
