import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { NagSuppressions } from '@common/helpers/cdk-nag';
import { S3DeliveryParams } from 'lib/types';

/** Properties for {@link SessionLogBucket}. */
export interface SessionLogBucketProps {
  readonly bucketName: string;
  readonly organizationId: string;
  readonly params: S3DeliveryParams;
  /** Delete the buckets and their objects with the stack (non-production only). */
  readonly isAutoDeleteObject: boolean;
}

/** Bucket in the Log Archive account that SSM Agent in every member account writes to. */
export class SessionLogBucket extends Construct {
  /** Receives the session logs under `<account ID>/<Region>/`. */
  public readonly bucket: s3.IBucket;

  /**
   * Creates the bucket, its access log bucket and the organization-wide bucket policy.
   *
   * @param scope - parent construct
   * @param id - construct ID
   * @param props - bucket settings
   */
  constructor(scope: Construct, id: string, props: SessionLogBucketProps) {
    super(scope, id);

    const common = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: props.isAutoDeleteObject ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: props.isAutoDeleteObject,
    };
    const expiration = cdk.Duration.days(props.params.expirationDays);

    const accessLogBucket = new s3.Bucket(this, 'AccessLogs', {
      ...common,
      lifecycleRules: [{ id: 'expire-access-logs', expiration }],
    });
    NagSuppressions.addResourceSuppressions(accessLogBucket, [
      { id: 'AwsSolutions-S1', reason: 'This bucket is the access log destination; logging it to itself would loop.' },
    ]);

    // SSE-S3, not a customer managed key: with a CMK every instance role in the organization would also need
    // kms:GenerateDataKey and kms:Decrypt on a key of another account.
    this.bucket = new s3.Bucket(this, 'Resource', {
      ...common,
      bucketName: props.bucketName,
      versioned: true,
      // The Log Archive account owns every object, whichever account uploaded it, and ACLs have no effect.
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      serverAccessLogsBucket: accessLogBucket,
      lifecycleRules: [
        {
          id: 'expire-session-logs',
          expiration,
          noncurrentVersionExpiration: expiration,
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
        },
      ],
    });

    const conditions: Record<string, Record<string, unknown>> = {
      StringEquals: { 'aws:PrincipalOrgID': props.organizationId },
    };
    if (props.params.principalOrgPaths) {
      conditions['ForAnyValue:StringLike'] = { 'aws:PrincipalOrgPaths': props.params.principalOrgPaths };
    }
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowOrgWriteOwnPrefix',
        principals: [new iam.AnyPrincipal()],
        // AWS documents s3:PutObjectAcl as required for a bucket of another account
        actions: ['s3:PutObject', 's3:PutObjectAcl'],
        // S3 replaces the policy variable with the account of the caller, so an account cannot write (or
        // overwrite) logs under the prefix of another account.
        resources: [this.bucket.arnForObjects('${aws:PrincipalAccount}/*')],
        conditions,
      }),
    );
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowOrgCheckEncryption',
        principals: [new iam.AnyPrincipal()],
        // s3EncryptionEnabled makes SSM Agent check the bucket encryption before it uploads
        actions: ['s3:GetEncryptionConfiguration'],
        resources: [this.bucket.bucketArn],
        conditions,
      }),
    );
  }
}
