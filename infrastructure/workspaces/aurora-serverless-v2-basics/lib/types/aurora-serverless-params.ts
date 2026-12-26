/**
 * Parameters for the Aurora PostgreSQL Serverless v2 basics pattern.
 */
export interface AuroraServerlessParams {
    /** CIDR of the VPC (isolated subnets only, no NAT gateway) */
    readonly vpcCidr: string;
    /** Number of AZs (Aurora needs subnets in at least 2) */
    readonly maxAzs: number;
    /** Name of the database created in the cluster */
    readonly databaseName: string;
    /**
     * Minimum capacity in ACUs (0.5 steps). `0` lets the instances pause when idle (auto-pause);
     * supported by Aurora PostgreSQL 16.3+ / 15.7+ / 14.12+ / 13.15+.
     */
    readonly minCapacity: number;
    /** Maximum capacity in ACUs (1 to 256, 0.5 steps). This is the cost ceiling of each instance. */
    readonly maxCapacity: number;
    /**
     * Idle minutes before an instance pauses (5 to 1440). Used only when `minCapacity` is 0.
     */
    readonly autoPauseMinutes: number;
    /** Adds a Serverless v2 reader in promotion tier 1 (scales with the writer, failover target) */
    readonly withReader: boolean;
    /** Automated backup retention in days (1 to 35) */
    readonly backupRetentionDays: number;
    /**
     * Deletion protection. When true the cluster also keeps a final snapshot on stack deletion
     * (RemovalPolicy.SNAPSHOT); when false the cluster is deleted with the stack (dev / test).
     */
    readonly deletionProtection: boolean;
    /** Alarm when the average ACUUtilization stays above this value (%) */
    readonly acuUtilizationAlarmPercent: number;
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}
