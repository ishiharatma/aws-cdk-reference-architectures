/**
 * A weekday cron schedule, evaluated in {@link SchedulerBasicsParams.timeZone}.
 */
export interface WeekdayCronParams {
    /** Hour of the day (0-23) in the schedule's time zone */
    readonly hour: number;
    /** Minute of the hour (0-59) */
    readonly minute: number;
    /** Day-of-week field of the cron expression, e.g. `MON-FRI` */
    readonly weekDay: string;
}

/**
 * Daily report schedule: cron in the local time zone -> Lambda.
 */
export interface DailyReportParams extends WeekdayCronParams {
    /** Flexible time window in minutes (Scheduler may start the target anywhere inside it). 0 turns the window off. */
    readonly flexibleWindowMinutes: number;
    /** Retry attempts when the target cannot be invoked (0-185, Scheduler default 185) */
    readonly retryAttempts: number;
    /** Give up and send the event to the dead-letter queue after this many minutes (1-1440, default 1440) */
    readonly maxEventAgeMinutes: number;
}

/**
 * Heartbeat schedule: rate expression -> Lambda.
 */
export interface HeartbeatParams {
    /** Interval in minutes */
    readonly rateMinutes: number;
    /** Create the schedule in the ENABLED state. Set false to create it disabled. */
    readonly enabled: boolean;
}

/**
 * One-time reminder: `at()` expression -> SNS topic (no Lambda).
 */
export interface OneTimeReminderParams {
    /**
     * Local wall-clock time in {@link SchedulerBasicsParams.timeZone}, `YYYY-MM-DDThh:mm:ss` without offset,
     * e.g. `2027-01-15T10:00:00` for 10:00 JST.
     */
    readonly at: string;
    /** Message published to the topic */
    readonly message: string;
}

/**
 * Stop EC2 instances on a schedule with a universal target (`ec2:stopInstances`, no Lambda).
 */
export interface StopInstancesParams extends WeekdayCronParams {
    /** Instance IDs passed to the StopInstances API */
    readonly instanceIds: string[];
    /** The scheduler role may stop only instances that carry this tag ... */
    readonly tagKey: string;
    /** ... with this value */
    readonly tagValue: string;
}

/**
 * Parameters for the EventBridge Scheduler basics pattern.
 */
export interface SchedulerBasicsParams {
    /** IANA time zone used by the cron and at() schedules, e.g. `Asia/Tokyo` */
    readonly timeZone: string;
    readonly dailyReport: DailyReportParams;
    readonly heartbeat: HeartbeatParams;
    /** Optional one-time reminder. The time must be in the future when the stack is deployed. */
    readonly oneTimeReminder?: OneTimeReminderParams;
    /** Optional evening stop of tagged EC2 instances */
    readonly stopInstances?: StopInstancesParams;
    /** Optional e-mail address subscribed to the notification topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
}
