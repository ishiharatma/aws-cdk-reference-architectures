import { ConsumerParams, QueueParams } from 'lib/types';

/** Lambda recommends a visibility timeout of at least six times the function timeout. */
export const VISIBILITY_TIMEOUT_FACTOR = 6;

/** Largest visibility timeout SQS accepts (12 hours). */
export const MAX_VISIBILITY_TIMEOUT_SECONDS = 12 * 60 * 60;

/**
 * Visibility timeout of the source queue for a Lambda consumer.
 *
 * Six times the function timeout leaves room for the event source mapping to retry a throttled invocation
 * before the message becomes visible again and is received a second time. The batching window is added
 * because a message is already in flight (invisible) while the mapping waits to fill the batch.
 */
export function visibilityTimeoutSeconds(consumer: ConsumerParams): number {
    return VISIBILITY_TIMEOUT_FACTOR * consumer.timeoutSeconds + consumer.maxBatchingWindowSeconds;
}

/** Throws on parameter combinations that would deploy but behave badly (or fail at deploy time). */
export function validateParams(queue: QueueParams, consumer: ConsumerParams): void {
    const errors: string[] = [];
    if (queue.retentionDays < 1 || queue.retentionDays > 14 || queue.dlqRetentionDays < 1 || queue.dlqRetentionDays > 14) {
        errors.push('retentionDays and dlqRetentionDays must be between 1 and 14');
    }
    if (queue.dlqRetentionDays <= queue.retentionDays) {
        errors.push(
            `dlqRetentionDays (${queue.dlqRetentionDays}) must be longer than retentionDays (${queue.retentionDays}): ` +
                'the enqueue timestamp is kept when a message is moved to the DLQ',
        );
    }
    if (queue.maxReceiveCount < 1 || queue.maxReceiveCount > 1000) {
        errors.push('maxReceiveCount must be between 1 and 1000');
    }
    if (consumer.timeoutSeconds < 1 || consumer.timeoutSeconds > 900) {
        errors.push('timeoutSeconds must be between 1 and 900');
    }
    if (consumer.maxConcurrency < 2 || consumer.maxConcurrency > 1000) {
        errors.push('maxConcurrency must be between 2 and 1000');
    }
    if (consumer.batchSize > 10 && consumer.maxBatchingWindowSeconds === 0) {
        errors.push('batchSize above 10 needs maxBatchingWindowSeconds > 0');
    }
    if (visibilityTimeoutSeconds(consumer) > MAX_VISIBILITY_TIMEOUT_SECONDS) {
        errors.push(`the derived visibility timeout (${visibilityTimeoutSeconds(consumer)} s) exceeds 12 hours`);
    }
    if (errors.length > 0) {
        throw new Error(`Invalid sqs-lambda-dlq-redrive parameters:\n- ${errors.join('\n- ')}`);
    }
}
