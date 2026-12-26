/**
 * Retry policy applied to the transient errors of a task state.
 */
export interface RetryParams {
    /** Total number of retries (not counting the first attempt) */
    readonly maxAttempts: number;
    /** Wait before the first retry (seconds) */
    readonly intervalSeconds: number;
    /** Multiplier applied to the wait after every retry (exponential backoff) */
    readonly backoffRate: number;
    /** Upper bound of the wait between two retries (seconds) */
    readonly maxDelaySeconds: number;
}

/**
 * Execution history logging of the state machine.
 */
export interface StateMachineLoggingParams {
    /**
     * Which execution history events go to CloudWatch Logs.
     * - `ALL`: every event (best while learning / developing, most log volume)
     * - `ERROR`: only failed states and executions (typical for production)
     * - `FATAL`: only failed executions
     * - `OFF`: no logs
     */
    readonly level: 'ALL' | 'ERROR' | 'FATAL' | 'OFF';
    /** Whether state input / output is written to the logs (can contain personal data) */
    readonly includeExecutionData: boolean;
    /** Retention of the log group (days) */
    readonly retentionDays: number;
}

/**
 * Parameters for the Step Functions basics pattern.
 */
export interface StepFunctionsBasicsParams {
    /** Logging of the state machine */
    readonly logging: StateMachineLoggingParams;
    /** Enables AWS X-Ray tracing of the executions */
    readonly tracingEnabled: boolean;
    /** Timeout of one execution (minutes) */
    readonly executionTimeoutMinutes: number;
    /** Wait state duration before the order is confirmed (seconds) */
    readonly confirmationWaitSeconds: number;
    /** Maximum number of order lines written in parallel by the Map state */
    readonly mapMaxConcurrency: number;
    /** Retry policy of the validation Lambda */
    readonly lambdaRetry: RetryParams;
    /** Retry policy of the DynamoDB writes */
    readonly dynamoRetry: RetryParams;
    /** Optional e-mail address subscribed to the notification topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}
