/**
 * Parameters for the S3-triggered batch pattern.
 */
export interface S3EventBatchParams {
    /** CIDR of the VPC that hosts the batch server */
    readonly vpcCidr: string;
    /** AZ of the batch server's subnet */
    readonly availabilityZone: string;
    /** Instance type of the batch server */
    readonly instanceType: string;
    /** Prefix of the object keys that start a batch run (relative, ends with `/`, e.g. `inbound/`) */
    readonly inboundPrefix: string;
    /** Prefix the batch writes its results to (relative, ends with `/`, e.g. `processed/`) */
    readonly outputPrefix: string;
    /**
     * How long Run Command waits for the agent to start the command (seconds), e.g. while the agent is unreachable.
     * SendCommand to a stopped instance does not wait: it fails with InvalidInstanceId and the execution fails.
     */
    readonly deliveryTimeoutSeconds: number;
    /** Longest run time of one batch (seconds). The agent kills the script when it is exceeded. */
    readonly commandTimeoutSeconds: number;
    /** Interval between two status checks of the running command (seconds) */
    readonly pollIntervalSeconds: number;
    /** Timeout of one state machine execution (minutes). Must be longer than the delivery and command timeouts together. */
    readonly executionTimeoutMinutes: number;
    /** How long EventBridge keeps retrying to start an execution (minutes) before the event goes to the DLQ */
    readonly maxEventAgeMinutes: number;
    /**
     * Optional: alarm when no file arrived for this many hours (for feeds expected at least once in that window).
     * Leave it out for feeds without a regular schedule.
     */
    readonly expectedArrivalHours?: number;
    /** Retention of the logs (days) */
    readonly logRetentionDays: number;
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}
