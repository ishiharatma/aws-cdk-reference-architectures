import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { ReplicationAlarmsConstruct } from 'lib/constructs/replication-alarms-construct';

/** Rule ID of the replication rule (also a dimension of the replication metrics). */
export const REPLICATION_RULE_ID = 'replicate-all-to-dr';

/** Props for {@link ReplicationSourceStack}. */
export interface ReplicationSourceStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
    readonly isAutoDeleteObject: boolean;
    /** Deterministic name of the source bucket */
    readonly bucketName: string;
    /** Deterministic name of the destination bucket created by the destination stack */
    readonly destinationBucketName: string;
    /** Alias of the replica KMS key created by the destination stack, e.g. `alias/example-dev-s3-replica` */
    readonly replicaKeyAlias: string;
}

/**
 * Source side: a versioned SSE-KMS bucket with a cross-region replication rule, lifecycle rules and
 * replication alarms.
 */
export class ReplicationSourceStack extends cdk.Stack {
    /** Source bucket */
    public readonly bucket: s3.IBucket;
    /** Role that S3 assumes to replicate */
    public readonly replicationRole: iam.IRole;

    /** Creates the source key, the replication role, the source bucket and the alarms. */
    constructor(scope: Construct, id: string, props: ReplicationSourceStackProps) {
        super(scope, id, props);
        const p = props.params.s3ReplicationLifecycle;
        const lc = p.sourceLifecycle;
        const prefix = `${props.project}-${props.environment}`;
        const dstRegion = p.destinationRegion;
        if (dstRegion === this.region) {
            throw new Error(`destinationRegion (${dstRegion}) must differ from the source region for cross-region replication`);
        }

        const sourceKey = new kms.Key(this, 'SourceKey', {
            alias: `alias/${prefix}-s3-source`,
            description: 'Encrypts the S3 source bucket',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        // The destination lives in another region. Instead of a cross-region reference (crossRegionReferences
        // = custom resource + SSM parameter), rebuild its ARNs from the deterministic names.
        const destinationBucket = s3.Bucket.fromBucketName(this, 'DestinationBucket', props.destinationBucketName);
        const replicaKeyArn =
            p.replicaKmsKeyArn ??
            this.formatArn({ service: 'kms', region: dstRegion, resource: 'alias', resourceName: props.replicaKeyAlias.replace(/^alias\//, '') });
        const replicaKey = kms.Key.fromKeyArn(this, 'ReplicaKey', replicaKeyArn);

        // Own role instead of the one Bucket creates: CDK would grant kms:Encrypt on the alias ARN, but IAM
        // evaluates KMS permissions against the key ARN, so the alias case needs a kms:ResourceAliases condition.
        const replicationRole = new iam.Role(this, 'ReplicationRole', {
            assumedBy: new iam.ServicePrincipal('s3.amazonaws.com'),
            description: `S3 replication from ${props.bucketName} to ${props.destinationBucketName}`,
        });

        this.bucket = new s3.Bucket(this, 'SourceBucket', {
            bucketName: props.bucketName,
            versioned: true,
            encryption: s3.BucketEncryption.KMS,
            encryptionKey: sourceKey,
            bucketKeyEnabled: true,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
            enforceSSL: true,
            replicationRole,
            replicationRules: [
                {
                    id: REPLICATION_RULE_ID,
                    // CDK omits Priority when there is only one rule, but S3 rejects a rule without it (InvalidRequest).
                    priority: 1,
                    destination: destinationBucket,
                    kmsKey: replicaKey,
                    // Objects encrypted with SSE-KMS are skipped unless this is enabled.
                    sseKmsEncryptedObjects: true,
                    deleteMarkerReplication: p.replicateDeleteMarkers,
                    // RTC requires replication metrics; with RTC the metrics get the 15-minute event threshold.
                    replicationTimeControl: p.enableReplicationTimeControl ? s3.ReplicationTimeValue.FIFTEEN_MINUTES : undefined,
                    metrics: s3.ReplicationTimeValue.FIFTEEN_MINUTES,
                },
            ],
            lifecycleRules: [
                {
                    id: 'current-to-intelligent-tiering',
                    transitions: [
                        {
                            storageClass: s3.StorageClass.INTELLIGENT_TIERING,
                            transitionAfter: cdk.Duration.days(lc.intelligentTieringAfterDays),
                        },
                    ],
                },
                {
                    id: 'noncurrent-to-glacier-ir-then-expire',
                    noncurrentVersionTransitions: [
                        {
                            storageClass: s3.StorageClass.GLACIER_INSTANT_RETRIEVAL,
                            transitionAfter: cdk.Duration.days(lc.noncurrentGlacierIrAfterDays),
                        },
                    ],
                    noncurrentVersionExpiration: cdk.Duration.days(lc.noncurrentExpirationDays),
                    noncurrentVersionsToRetain: lc.noncurrentVersionsToRetain,
                },
                {
                    id: 'abort-incomplete-multipart-upload',
                    abortIncompleteMultipartUploadAfter: cdk.Duration.days(lc.abortIncompleteMultipartUploadDays),
                },
                {
                    // ExpiredObjectDeleteMarker cannot share a rule with a current-version expiration, so it has its own.
                    id: 'remove-expired-delete-markers',
                    expiredObjectDeleteMarker: true,
                },
            ],
            removalPolicy: props.isAutoDeleteObject ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
            autoDeleteObjects: props.isAutoDeleteObject,
        });

        this.replicationRole = replicationRole;
        this.addReplicationPermissions(replicationRole, destinationBucket, sourceKey, replicaKeyArn, props.replicaKeyAlias, dstRegion, !!p.replicaObjectLock, !p.replicaKmsKeyArn);

        new ReplicationAlarmsConstruct(this, 'ReplicationAlarms', {
            prefix,
            sourceBucketName: props.bucketName,
            destinationBucketName: props.destinationBucketName,
            ruleId: REPLICATION_RULE_ID,
            alarms: p.alarms,
            notificationEmail: p.notificationEmail,
        });

        new cdk.CfnOutput(this, 'SourceBucketName', { value: this.bucket.bucketName });
        new cdk.CfnOutput(this, 'ReplicationRoleArn', { value: this.replicationRole.roleArn });
    }

    /** Least-privilege permissions for SSE-KMS cross-region replication. */
    private addReplicationPermissions(
        role: iam.Role,
        destination: s3.IBucket,
        sourceKey: kms.IKey,
        replicaKeyArn: string,
        replicaKeyAlias: string,
        dstRegion: string,
        objectLock: boolean,
        useAlias: boolean,
    ): void {
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'SourceBucketConfiguration',
                actions: ['s3:GetReplicationConfiguration', 's3:ListBucket'],
                resources: [this.bucket.bucketArn],
            }),
        );
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'SourceObjectVersions',
                actions: [
                    's3:GetObjectVersionForReplication',
                    's3:GetObjectVersionAcl',
                    's3:GetObjectVersionTagging',
                    // Needed when the destination has Object Lock (retention and legal hold are replicated).
                    ...(objectLock ? ['s3:GetObjectRetention', 's3:GetObjectLegalHold'] : []),
                ],
                resources: [this.bucket.arnForObjects('*')],
            }),
        );
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'DestinationReplicate',
                actions: ['s3:ReplicateObject', 's3:ReplicateDelete', 's3:ReplicateTags'],
                resources: [destination.arnForObjects('*')],
            }),
        );
        // With S3 Bucket Keys the encryption context is the bucket ARN, without them the object ARN: allow both.
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'DecryptSourceObjects',
                actions: ['kms:Decrypt'],
                resources: [sourceKey.keyArn],
                conditions: {
                    StringEquals: { 'kms:ViaService': `s3.${this.region}.amazonaws.com` },
                    StringLike: { 'kms:EncryptionContext:aws:s3:arn': [this.bucket.bucketArn, this.bucket.arnForObjects('*')] },
                },
            }),
        );
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'EncryptReplicas',
                actions: ['kms:Encrypt', 'kms:GenerateDataKey'],
                // An alias ARN in Resource does not match KMS calls on the key: match any key in the DR region that
                // carries the alias. With an explicit key ARN, scope to that key.
                resources: useAlias
                    ? [this.formatArn({ service: 'kms', region: dstRegion, resource: 'key', resourceName: '*' })]
                    : [replicaKeyArn],
                conditions: {
                    StringEquals: { 'kms:ViaService': `s3.${dstRegion}.amazonaws.com` },
                    StringLike: { 'kms:EncryptionContext:aws:s3:arn': [destination.bucketArn, destination.arnForObjects('*')] },
                    ...(useAlias ? { 'ForAnyValue:StringEquals': { 'kms:ResourceAliases': replicaKeyAlias } } : {}),
                },
            }),
        );
    }
}
