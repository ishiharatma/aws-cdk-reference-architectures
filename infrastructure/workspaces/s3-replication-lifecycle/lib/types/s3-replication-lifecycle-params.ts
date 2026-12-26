/**
 * Optional S3 Object Lock on the destination (replica) bucket.
 */
export interface ReplicaObjectLockParams {
    /**
     * Default retention mode applied to every replica.
     * - `GOVERNANCE`: users with `s3:BypassGovernanceRetention` can still delete
     * - `COMPLIANCE`: nobody, including the root user, can delete before the retention ends
     */
    readonly mode: 'GOVERNANCE' | 'COMPLIANCE';
    /** Default retention in days */
    readonly retentionDays: number;
}

/**
 * Lifecycle settings of the source bucket.
 */
export interface SourceLifecycleParams {
    /** Days after creation before current versions move to S3 Intelligent-Tiering */
    readonly intelligentTieringAfterDays: number;
    /** Days after becoming noncurrent before noncurrent versions move to S3 Glacier Instant Retrieval */
    readonly noncurrentGlacierIrAfterDays: number;
    /** Days after becoming noncurrent before noncurrent versions are deleted */
    readonly noncurrentExpirationDays: number;
    /** Newest noncurrent versions kept even after `noncurrentExpirationDays` */
    readonly noncurrentVersionsToRetain: number;
    /** Days before incomplete multipart uploads are aborted */
    readonly abortIncompleteMultipartUploadDays: number;
}

/**
 * Lifecycle settings of the destination (replica) bucket.
 */
export interface DestinationLifecycleParams {
    /** Days after creation before replicas move to S3 Glacier Instant Retrieval */
    readonly glacierIrAfterDays: number;
    /** Days after becoming noncurrent before noncurrent replica versions are deleted */
    readonly noncurrentExpirationDays: number;
    /** Days before incomplete multipart uploads are aborted */
    readonly abortIncompleteMultipartUploadDays: number;
}

/**
 * Alarm thresholds for the replication metrics.
 */
export interface ReplicationAlarmParams {
    /** Alarm when the maximum ReplicationLatency (seconds) exceeds this value. 900 s = the RTC 15-minute target. */
    readonly latencyThresholdSeconds: number;
    /** Consecutive 5-minute periods above the latency threshold before alarming */
    readonly latencyEvaluationPeriods: number;
    /** Alarm when OperationsFailedReplication in 5 minutes is at or above this value */
    readonly failedOperationsThreshold: number;
}

/**
 * Parameters for the S3 replication + lifecycle pattern.
 */
export interface S3ReplicationLifecycleParams {
    /** Region of the destination bucket (must differ from the source region for CRR) */
    readonly destinationRegion: string;
    /** Enable S3 Replication Time Control (15-minute SLA, extra charge per GB) */
    readonly enableReplicationTimeControl: boolean;
    /** Replicate delete markers so that a delete in the source hides the object in the replica too */
    readonly replicateDeleteMarkers: boolean;
    /**
     * Destination KMS key ARN. Leave unset to use the alias created by the destination stack
     * (`alias/<project>-<env>-s3-replica`), so the source stack needs no value from the other region.
     */
    readonly replicaKmsKeyArn?: string;
    /** Source bucket lifecycle */
    readonly sourceLifecycle: SourceLifecycleParams;
    /** Destination bucket lifecycle */
    readonly destinationLifecycle: DestinationLifecycleParams;
    /** Object Lock on the destination bucket. Off when unset. */
    readonly replicaObjectLock?: ReplicaObjectLockParams;
    /** Replication alarm thresholds */
    readonly alarms: ReplicationAlarmParams;
    /** Optional e-mail address subscribed to the alarm topic */
    readonly notificationEmail?: string;
}
