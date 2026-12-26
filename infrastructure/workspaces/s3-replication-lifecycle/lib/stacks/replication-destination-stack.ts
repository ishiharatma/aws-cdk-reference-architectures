import * as cdk from 'aws-cdk-lib';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';

/** Props for {@link ReplicationDestinationStack}. */
export interface ReplicationDestinationStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
    readonly isAutoDeleteObject: boolean;
    /** Deterministic name of the destination bucket (also used by the source stack) */
    readonly bucketName: string;
    /** Deterministic alias of the replica KMS key (also used by the source stack), e.g. `alias/example-dev-s3-replica` */
    readonly replicaKeyAlias: string;
}

/**
 * Destination (replica) side: a versioned, SSE-KMS bucket in the DR region.
 *
 * Deployed first. It exports nothing: the source stack rebuilds the bucket ARN and the key alias ARN
 * from the same deterministic names, so no cross-region reference is needed.
 */
export class ReplicationDestinationStack extends cdk.Stack {
    /** Destination bucket */
    public readonly bucket: s3.IBucket;
    /** KMS key that encrypts the replicas */
    public readonly replicaKey: kms.IKey;

    /** Creates the replica key and the destination bucket. */
    constructor(scope: Construct, id: string, props: ReplicationDestinationStackProps) {
        super(scope, id, props);
        const p = props.params.s3ReplicationLifecycle;
        const lc = p.destinationLifecycle;
        const objectLock = p.replicaObjectLock;

        const replicaKey = new kms.Key(this, 'ReplicaKey', {
            alias: props.replicaKeyAlias,
            description: 'Encrypts the S3 replicas in the DR region',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        // Objects under Object Lock cannot be deleted by autoDeleteObjects, so keep the bucket when it is on.
        const autoDelete = props.isAutoDeleteObject && !objectLock;

        this.bucket = new s3.Bucket(this, 'DestinationBucket', {
            bucketName: props.bucketName,
            // Replication requires versioning on both buckets.
            versioned: true,
            encryption: s3.BucketEncryption.KMS,
            encryptionKey: replicaKey,
            // S3 Bucket Keys cut the KMS request charge for every replicated object.
            bucketKeyEnabled: true,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
            enforceSSL: true,
            objectLockEnabled: objectLock ? true : undefined,
            objectLockDefaultRetention: objectLock
                ? objectLock.mode === 'COMPLIANCE'
                    ? s3.ObjectLockRetention.compliance(cdk.Duration.days(objectLock.retentionDays))
                    : s3.ObjectLockRetention.governance(cdk.Duration.days(objectLock.retentionDays))
                : undefined,
            lifecycleRules: [
                {
                    id: 'replicas-to-glacier-ir',
                    // Lifecycle actions are not replicated: the replica bucket needs its own rules.
                    transitions: [
                        {
                            storageClass: s3.StorageClass.GLACIER_INSTANT_RETRIEVAL,
                            transitionAfter: cdk.Duration.days(lc.glacierIrAfterDays),
                        },
                    ],
                },
                {
                    id: 'expire-noncurrent-replicas',
                    noncurrentVersionExpiration: cdk.Duration.days(lc.noncurrentExpirationDays),
                },
                {
                    id: 'abort-incomplete-multipart-upload',
                    abortIncompleteMultipartUploadAfter: cdk.Duration.days(lc.abortIncompleteMultipartUploadDays),
                },
                {
                    // Replicated delete markers stay after their noncurrent versions expire; remove them.
                    id: 'remove-expired-delete-markers',
                    expiredObjectDeleteMarker: true,
                },
            ],
            removalPolicy: autoDelete ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
            autoDeleteObjects: autoDelete,
        });

        this.replicaKey = replicaKey;
        new cdk.CfnOutput(this, 'DestinationBucketName', { value: this.bucket.bucketName });
        new cdk.CfnOutput(this, 'ReplicaKeyArn', { value: this.replicaKey.keyArn });
    }
}
