import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    s3ReplicationLifecycle: {
        destinationRegion: 'ap-northeast-3',
        enableReplicationTimeControl: true,
        replicateDeleteMarkers: true,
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
        alarms: {
            latencyThresholdSeconds: 900,
            latencyEvaluationPeriods: 2,
            failedOperationsThreshold: 1,
        },
        notificationEmail: 'ops@example.com',
    },
};

params[Environment.TEST] = testParams;
