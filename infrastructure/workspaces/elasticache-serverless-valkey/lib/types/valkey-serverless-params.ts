/**
 * Parameters for the ElastiCache Serverless for Valkey pattern.
 */
export interface ValkeyServerlessParams {
    /** CIDR of the VPC (isolated subnets only, no NAT gateway) */
    readonly vpcCidr: string;
    /** Number of AZs. A serverless cache needs subnets in 2 or 3 AZs. */
    readonly maxAzs: number;
    /** Valkey major engine version (for example `8`) */
    readonly majorEngineVersion: string;
    /**
     * Upper limit of stored data in GB (1 to 5000). Writes beyond it are rejected (evictions / OOM errors),
     * so the limit caps the storage part of the bill.
     */
    readonly maxDataStorageGb: number;
    /**
     * Upper limit of ElastiCache Processing Units per second (1000 to 15,000,000). Requests beyond it are throttled,
     * so the limit caps the request part of the bill.
     */
    readonly maxEcpuPerSecond: number;
    /** Number of days automatic snapshots are kept (0 disables automatic snapshots, max 35) */
    readonly snapshotRetentionDays: number;
    /** Daily snapshot start time in UTC, `HH:MM` (used when snapshotRetentionDays > 0) */
    readonly dailySnapshotTime: string;
    /**
     * Name of the application user. It authenticates with IAM, so the user ID and the user name are the same
     * (lowercase letters, digits and hyphens, starting with a letter).
     */
    readonly appUserName: string;
    /** Key pattern the application user may access (Valkey ACL key pattern, for example `app:*`) */
    readonly appKeyPattern: string;
    /** Alarm when BytesUsedForCache exceeds this share of maxDataStorageGb (%) */
    readonly storageAlarmPercent: number;
    /** Alarm when ElastiCacheProcessingUnits exceeds this share of maxEcpuPerSecond (%) */
    readonly ecpuAlarmPercent: number;
    /**
     * When true the cache is kept on stack deletion (RemovalPolicy.RETAIN) and the key and logs are retained;
     * when false everything is deleted with the stack (dev / test).
     */
    readonly retainOnDelete: boolean;
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}
