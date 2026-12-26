/**
 * Which AWS Health event categories are notified.
 */
export interface HealthNotificationParams {
    /** `issue`: service events that affect the account (outages, degraded performance) */
    readonly issues: boolean;
    /** `scheduledChange`: maintenance that needs action or a decision (EC2 retirement, RDS upgrades, ...) */
    readonly scheduledChanges: boolean;
    /**
     * `accountNotification`: informational notices (billing, deprecations). Off by default: they are numerous,
     * rarely urgent and already e-mailed to the account's contacts.
     */
    readonly accountNotifications: boolean;
}

/**
 * Parameters for the account-level operations notification baseline.
 */
export interface OpsNotificationParams {
    /** Optional e-mail address subscribed to the notification topics (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
    /**
     * Also deploy a stack in us-east-1. AWS Health events of global services (IAM, CloudFront, Route 53, ...)
     * and most console sign-ins, the root user's included, are delivered to the us-east-1 event bus only.
     * Ignored when the home region already is us-east-1.
     */
    readonly globalRegionStack: boolean;
    readonly health: HealthNotificationParams;
    /** Notify AWS Backup backup/copy/restore jobs that failed, were aborted or expired */
    readonly backupJobFailures: boolean;
    /** Notify ACM certificates approaching expiration (ACM sends this daily from 45 days before expiry) */
    readonly acmCertificateExpiration: boolean;
    /**
     * EC2 instance states to notify (e.g. `['stopped', 'terminated']`). Leave undefined to disable:
     * in Auto Scaling or ECS-on-EC2 fleets, instances come and go by design.
     */
    readonly ec2InstanceStates?: string[];
    /** RDS event categories to notify for DB instances and clusters (e.g. `['failure', 'failover', 'low storage']`) */
    readonly rdsEventCategories?: string[];
    /** Notify GuardDuty findings with at least this severity (7 = High). Leave undefined to disable. */
    readonly guardDutyMinSeverity?: number;
    /** Notify new, active Security Hub findings labelled CRITICAL (needs Security Hub enabled) */
    readonly securityHubCritical: boolean;
    /** Notify AWS console sign-ins by the root user (needs CloudTrail enabled in the account) */
    readonly rootSignIn: boolean;
}
