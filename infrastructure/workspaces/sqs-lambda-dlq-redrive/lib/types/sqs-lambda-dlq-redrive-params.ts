/**
 * How the source queue and the dead-letter queue are encrypted at rest.
 * - `SQS_MANAGED`: SSE-SQS. No key to manage, no KMS charges, no key policy to get right.
 * - `KMS`: SSE-KMS with a customer managed key created by this stack. Use it when you need key-level
 *   access control or CloudTrail records of every decrypt. Both queues use the same key, so moving
 *   messages from the DLQ back to the source needs permissions on one key only.
 */
export type QueueEncryptionMode = 'SQS_MANAGED' | 'KMS';

/**
 * Source queue and dead-letter queue settings.
 */
export interface QueueParams {
    /** Encryption at rest for both queues */
    readonly encryption: QueueEncryptionMode;
    /** Source queue message retention (days, 1-14) */
    readonly retentionDays: number;
    /**
     * Dead-letter queue message retention (days, 1-14). Must be longer than `retentionDays`: a standard queue
     * keeps the original enqueue timestamp when it moves a message to the DLQ, so the time already spent in
     * the source queue counts against the DLQ retention.
     */
    readonly dlqRetentionDays: number;
    /** Receives before a message is moved to the DLQ (redrive policy `maxReceiveCount`) */
    readonly maxReceiveCount: number;
}

/**
 * Consumer Lambda function and its event source mapping.
 */
export interface ConsumerParams {
    /** Function timeout (seconds). The queue visibility timeout is derived from it. */
    readonly timeoutSeconds: number;
    /** Function memory (MB) */
    readonly memorySize: number;
    /** Messages per invocation (1-10000; more than 10 needs `maxBatchingWindowSeconds` > 0) */
    readonly batchSize: number;
    /** How long the event source mapping waits to fill a batch (seconds, 0-300) */
    readonly maxBatchingWindowSeconds: number;
    /** Maximum concurrent invocations by this event source mapping (2-1000) */
    readonly maxConcurrency: number;
    /** Log retention (days) of the function log group */
    readonly logRetentionDays: number;
}

/**
 * Alarm settings.
 */
export interface AlarmParams {
    /** Alarm when the oldest message in the source queue is older than this (seconds) */
    readonly oldestMessageAgeSeconds: number;
    /** Consecutive 1-minute periods above `oldestMessageAgeSeconds` before alarming */
    readonly oldestMessageAgeEvaluationPeriods: number;
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}

/**
 * Parameters for the SQS -> Lambda with DLQ and redrive pattern.
 */
export interface SqsLambdaDlqRedriveParams {
    readonly queue: QueueParams;
    readonly consumer: ConsumerParams;
    readonly alarms: AlarmParams;
}
