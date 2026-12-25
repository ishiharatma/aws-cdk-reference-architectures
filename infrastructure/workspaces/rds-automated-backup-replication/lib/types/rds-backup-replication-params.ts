/**
 * Parameters for the RDS automated backup replication pattern.
 */
export interface RdsBackupReplicationParams {
    /** DR Region that receives the replicated automated backups (e.g. `ap-northeast-3`) */
    readonly destinationRegion: string;
    /** CIDR of the sample VPC in the primary Region */
    readonly vpcCidr: string;
    /** AZs of the sample VPC (2) */
    readonly availabilityZones: string[];
    /** Instance class of the sample database, e.g. `t4g.micro` */
    readonly instanceType: string;
    /** Automated backup retention in the primary Region (days, 1 to 35) */
    readonly backupRetentionDays: number;
    /** Retention of the replicated backups in the DR Region (days, 1 to 35) */
    readonly replicationRetentionDays: number;
    /** Interval of the replication check (minutes) */
    readonly checkIntervalMinutes: number;
    /** Consecutive unhealthy checks before alarming. Missing checks count as unhealthy. */
    readonly unhealthyChecks: number;
    /** Alarm when the DR copy is behind the source by more than this many minutes */
    readonly maxLagMinutes: number;
    /** Alarm when the newest restorable time of the source is older than this many minutes */
    readonly maxSourceAgeMinutes: number;
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}
