import { params, EnvParams } from 'parameters/environments';
import { Environment } from "@common/parameters/environments";

/**
 * Development Environment Parameters
 */
const devParams: EnvParams = {
    // Account ID
    //accountId: process.env.CDK_DEFAULT_ACCOUNT || '111111111111', // if you want to specify

    region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
    tags: {},

    s3ReplicationLifecycle: {
        destinationRegion: 'ap-northeast-3',
        // RTC adds a per-GB charge; turn it off when a best-effort (usually minutes) replication is enough
        enableReplicationTimeControl: true,
        replicateDeleteMarkers: true,
        // replicaKmsKeyArn: 'arn:aws:kms:ap-northeast-3:111111111111:key/...', // to use an existing key
        sourceLifecycle: {
            intelligentTieringAfterDays: 30,
            noncurrentGlacierIrAfterDays: 30,
            noncurrentExpirationDays: 120,
            noncurrentVersionsToRetain: 3,
            abortIncompleteMultipartUploadDays: 7,
        },
        destinationLifecycle: {
            glacierIrAfterDays: 30,
            noncurrentExpirationDays: 120,
            abortIncompleteMultipartUploadDays: 7,
        },
        // Uncomment to make the replicas immutable (the destination bucket is then retained on destroy)
        // replicaObjectLock: { mode: 'GOVERNANCE', retentionDays: 30 },
        alarms: {
            latencyThresholdSeconds: 900,
            latencyEvaluationPeriods: 2,
            failedOperationsThreshold: 1,
        },
        // notificationEmail: 'ops@example.com',
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
