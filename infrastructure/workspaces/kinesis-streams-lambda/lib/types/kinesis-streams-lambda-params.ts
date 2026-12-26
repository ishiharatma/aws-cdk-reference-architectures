/**
 * Capacity mode of the data stream.
 * - `ON_DEMAND`: Kinesis scales shards for you. Billed per stream hour and per GB written/read.
 * - `PROVISIONED`: you choose the shard count. Billed per shard hour and per PUT payload unit.
 */
export type StreamCapacityMode = 'ON_DEMAND' | 'PROVISIONED';

/**
 * Server-side encryption of the data stream.
 * - `MANAGED`: the AWS managed key `aws/kinesis`. No key policy to manage; consumers need no KMS permissions.
 * - `KMS`: a customer managed key created by this stack, for key-level access control and CloudTrail records
 *   of key use. Every producer and consumer then calls KMS, which adds KMS request charges.
 */
export type StreamEncryptionMode = 'MANAGED' | 'KMS';

/**
 * Kinesis data stream settings.
 */
export interface StreamParams {
    /** Server-side encryption */
    readonly encryption: StreamEncryptionMode;
    /** Capacity mode */
    readonly capacityMode: StreamCapacityMode;
    /** Shard count, used only with `PROVISIONED` (each shard: 1 MB/s or 1,000 records/s in, 2 MB/s out) */
    readonly shardCount: number;
    /** Data retention (hours, 24-8760). Failed batches can be re-read by sequence number only while retained. */
    readonly retentionHours: number;
}

/**
 * Consumer Lambda function and its Kinesis event source mapping.
 */
export interface ConsumerParams {
    /** Function timeout (seconds) */
    readonly timeoutSeconds: number;
    /** Function memory (MB) */
    readonly memorySize: number;
    /** Records per invocation (1-10000) */
    readonly batchSize: number;
    /** How long the mapping waits to fill a batch (seconds, 0-300) */
    readonly maxBatchingWindowSeconds: number;
    /** Concurrent batches per shard (1-10). Records with the same partition key stay in order. */
    readonly parallelizationFactor: number;
    /** Split a failed batch in two and retry each half */
    readonly bisectBatchOnError: boolean;
    /** Discard (send to the failure queue) records older than this (seconds, 60-604800) */
    readonly maxRecordAgeSeconds: number;
    /** Retries of a failed batch before it goes to the failure queue (0-10000) */
    readonly retryAttempts: number;
    /** Optional tumbling window for stateful aggregation (seconds, 1-900). Omit to disable. */
    readonly tumblingWindowSeconds?: number;
    /** Log retention (days) of the function log group */
    readonly logRetentionDays: number;
}

/**
 * Alarm settings.
 */
export interface AlarmParams {
    /** Alarm when the consumer's iterator age (maximum, 1 minute) is above this (milliseconds) */
    readonly iteratorAgeMilliseconds: number;
    /** Consecutive 1-minute periods above the threshold before alarming */
    readonly iteratorAgeEvaluationPeriods: number;
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}

/**
 * Parameters for the Kinesis Data Streams -> Lambda pattern.
 */
export interface KinesisStreamsLambdaParams {
    readonly stream: StreamParams;
    readonly consumer: ConsumerParams;
    readonly alarms: AlarmParams;
}
