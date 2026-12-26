/**
 * Topic type.
 * - `STANDARD`: best-effort ordering, at-least-once delivery, nearly unlimited throughput.
 * - `FIFO`: strict ordering per message group and deduplication. The topic and every subscribed queue
 *   (including the dead-letter queues) must be FIFO.
 */
export type TopicType = 'STANDARD' | 'FIFO';

/**
 * Queue settings shared by the three subscriber queues.
 */
export interface SubscriberQueueParams {
    /** Subscriber queue message retention (days, 1-14) */
    readonly retentionDays: number;
    /** Dead-letter queue retention (days, 1-14). Longer than `retentionDays`. */
    readonly dlqRetentionDays: number;
    /** Receives before a message is moved to the queue's own dead-letter queue */
    readonly maxReceiveCount: number;
    /** Visibility timeout (seconds) */
    readonly visibilityTimeoutSeconds: number;
}

/**
 * Subscription filter values.
 */
export interface FilterParams {
    /** `eventType` message attribute prefix delivered to the orders queue (attribute scope, prefix match) */
    readonly orderEventTypePrefix: string;
    /** Minimum `amount` in the message body delivered to the high-value queue (body scope, numeric match) */
    readonly highValueMinAmount: number;
    /** `currency` values in the message body delivered to the high-value queue (body scope, exact match) */
    readonly highValueCurrencies: string[];
}

/**
 * Optional consumer Lambda function on the orders queue.
 */
export interface ConsumerParams {
    /** Create the consumer function */
    readonly enabled: boolean;
    /** Function timeout (seconds). Must be at most 1/6 of the queue visibility timeout. */
    readonly timeoutSeconds: number;
    /** Messages per invocation (FIFO queues: at most 10) */
    readonly batchSize: number;
    /** Log retention (days) */
    readonly logRetentionDays: number;
}

/**
 * Alarm settings.
 */
export interface AlarmParams {
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}

/**
 * Parameters for the SNS -> SQS fan-out with subscription filter policies pattern.
 */
export interface SnsSqsFanoutFilterParams {
    readonly topicType: TopicType;
    readonly queues: SubscriberQueueParams;
    readonly filters: FilterParams;
    readonly consumer: ConsumerParams;
    readonly alarms: AlarmParams;
}
