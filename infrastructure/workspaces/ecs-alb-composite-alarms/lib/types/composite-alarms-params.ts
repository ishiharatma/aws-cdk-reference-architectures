/**
 * Parameters for the sample ECS Fargate service behind the ALB.
 */
export interface SampleServiceParams {
    /** CIDR of the sample VPC */
    readonly vpcCidr: string;
    /** AZs of the VPC (2 or 3). The AZ-skew alarms are created per AZ. */
    readonly availabilityZones: string[];
    /** Container image for the sample service (a public image that answers HTTP 200 on `/`) */
    readonly containerImage: string;
    /** Container port */
    readonly containerPort: number;
    /** Task count while the service is up. The AZ-skew alarms are created only when this is 2 or more. */
    readonly desiredCount: number;
    /** Fargate task CPU units */
    readonly cpu: number;
    /** Fargate task memory (MiB) */
    readonly memoryLimitMiB: number;
    /** ALB health check path */
    readonly healthCheckPath: string;
    /**
     * Optional business-hours schedule. When set, Application Auto Scaling scales the service to 0 at
     * `stopCron` and back to `desiredCount` at `startCron` (cron expressions in `timeZone`), and the
     * "service down" / "ELB 5xx" alarms are gated to fire only while the service is scheduled to be up.
     */
    readonly schedule?: ServiceScheduleParams;
}

/**
 * Business-hours schedule for the sample service.
 */
export interface ServiceScheduleParams {
    /** IANA time zone for the cron expressions (e.g. `Asia/Tokyo`) */
    readonly timeZone: string;
    /** Application Auto Scaling cron expression to scale up, e.g. `cron(0 9 ? * MON-FRI *)` */
    readonly startCron: string;
    /** Application Auto Scaling cron expression to scale to zero, e.g. `cron(0 21 ? * MON-FRI *)` */
    readonly stopCron: string;
}

/**
 * Thresholds for the service health alarms. All values here are samples: tune them to the request
 * volume and recovery behaviour of each workload.
 */
export interface ServiceHealthThresholds {
    /** Alarm when target 5xx exceed this share of requests (%) */
    readonly target5xxRatePercent: number;
    /** Below this many requests in the period, the 5xx rate is treated as 0 to avoid alarms on a handful of requests */
    readonly target5xxMinimumRequests: number;
    /** Consecutive 5-minute periods above the 5xx rate threshold before alarming */
    readonly target5xxEvaluationPeriods: number;
    /** Alarm when the ALB itself returns more than this many 5xx in 5 minutes */
    readonly elb5xxCount: number;
    /** Minutes of "no healthy target" that count as "service down" */
    readonly serviceDownMinutes: number;
    /** Minutes of "unhealthy target" that count as "partially degraded" */
    readonly unhealthyMinutes: number;
    /**
     * After the service had no healthy target, the partial-degradation, AZ-skew and ELB-5xx notifications
     * are suppressed for this many minutes, so one outage sends one "service down" notification.
     */
    readonly suppressAfterDownMinutes: number;
    /** Minutes with no healthy target in one AZ before alarming that the tasks are skewed to the other AZs */
    readonly azSkewMinutes: number;
    /** Minutes the desired task count must stay at 1 or more before the service counts as "scheduled up" */
    readonly scheduledUpMinutes: number;
}

/**
 * Parameters for the ECS + ALB composite alarm pattern.
 */
export interface EcsAlbCompositeAlarmsParams {
    readonly service: SampleServiceParams;
    readonly thresholds: ServiceHealthThresholds;
    /** Optional e-mail address subscribed to the alarm topic (confirm the subscription by e-mail) */
    readonly notificationEmail?: string;
    /** Optional URL of the alarm runbook, appended to every alarm description */
    readonly runbookUrl?: string;
}
