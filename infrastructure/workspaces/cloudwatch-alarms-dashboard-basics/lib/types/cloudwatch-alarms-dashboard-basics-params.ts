/** How an alarm treats periods with no data points. Mirrors `cloudwatch.TreatMissingData`. */
export type MissingDataPolicy = 'breaching' | 'notBreaching' | 'ignore' | 'missing';

/**
 * Settings shared by the static threshold alarms.
 * An alarm looks at the last `evaluationPeriods` periods of `periodMinutes` each and goes to ALARM
 * when at least `datapointsToAlarm` of them breach ("M out of N").
 */
export interface AlarmWindowParams {
    /** Length of one period in minutes (1, 5, 10, 15, 30, 60 ... standard resolution metrics need 1 minute or more) */
    readonly periodMinutes: number;
    /** N: how many of the most recent periods are evaluated */
    readonly evaluationPeriods: number;
    /** M: how many of those N periods must breach (1 <= M <= N) */
    readonly datapointsToAlarm: number;
}

/**
 * Alarm thresholds. Sample values: tune them to the real traffic.
 */
export interface CloudWatchAlarmParams {
    readonly window: AlarmWindowParams;
    /** Errors alarm: Sum of Errors in one period >= this value */
    readonly errorsThreshold: number;
    /** Error-rate alarm: 100 * Errors / Invocations >= this percentage */
    readonly errorRatePercentThreshold: number;
    /** Anomaly detection band width in standard deviations (2 is the console default) */
    readonly durationAnomalyBandWidth: number;
    /** Metric filter alarm: number of ERROR level log lines in one period >= this value */
    readonly errorLogLinesThreshold: number;
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}

/**
 * Parameters for the CloudWatch alarms and dashboard basics pattern.
 */
export interface CloudWatchBasicsParams {
    /** Namespace of the custom metrics the sample function publishes with Embedded Metric Format */
    readonly metricNamespace: string;
    /** Retention of the function's log group, in days (a value CloudWatch Logs accepts, e.g. 7, 14, 30) */
    readonly logRetentionDays: number;
    /** Percentage (0-100) of invocations in which the sample function raises an error on purpose */
    readonly sampleErrorPercent: number;
    readonly alarms: CloudWatchAlarmParams;
}
