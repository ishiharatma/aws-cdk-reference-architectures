/**
 * Asynchronous invocation settings (applied to the `live` alias).
 */
export interface AsyncInvokeParams {
    /** How long Lambda keeps an async event in its internal queue before giving up (60 to 21600 seconds) */
    readonly maxEventAgeSeconds: number;
    /** How many times Lambda retries a failed async invocation (0 to 2) */
    readonly retryAttempts: number;
}

/**
 * Alarm thresholds. Sample values: tune them to each function's traffic.
 */
export interface LambdaAlarmParams {
    /** Alarm when the function reports at least this many errors in one period */
    readonly errorsThreshold: number;
    /** Alarm when the function is throttled at least this many times in one period */
    readonly throttlesThreshold: number;
    /** Alarm period in minutes */
    readonly periodMinutes: number;
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}

/**
 * Parameters for the Lambda basics pattern.
 */
export interface LambdaBasicsParams {
    /** Memory in MB (128 to 10240). CPU is allocated in proportion to memory. */
    readonly memorySize: number;
    /** Timeout in seconds (1 to 900). Keep it close to the real worst case, not the maximum. */
    readonly timeoutSeconds: number;
    /**
     * Optional reserved concurrency. Caps the function and guarantees it that many concurrent executions.
     * Leave it unset on new accounts: their account concurrency can be as low as 10, and reserving any of
     * it fails the deployment because 10 must stay unreserved.
     */
    readonly reservedConcurrentExecutions?: number;
    /** Retention of the function's own log group, in days (a value CloudWatch Logs accepts, e.g. 7, 14, 30) */
    readonly logRetentionDays: number;
    /** Application log level written by the function (JSON log format) */
    readonly applicationLogLevel: 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
    /** Sample value passed to the function as the `GREETING` environment variable */
    readonly greeting: string;
    readonly asyncInvoke: AsyncInvokeParams;
    readonly alarms: LambdaAlarmParams;
}
