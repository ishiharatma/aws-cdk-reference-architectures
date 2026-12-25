import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { ServiceHealthThresholds } from 'lib/types';
import { alarmDescription, alarmName } from 'lib/constructs/alarm-text';

/** One ALB target group that the service is registered in. */
export interface ServiceTargetSource {
    /** Short label used in alarm names, e.g. `public` or `internal` */
    readonly label: string;
    /** `LoadBalancer` dimension value (`app/<name>/<id>`) */
    readonly loadBalancerFullName: string;
    /** `TargetGroup` dimension value (`targetgroup/<name>/<id>`) */
    readonly targetGroupFullName: string;
}

/** Gate that limits notifications to the hours when the service is scheduled to run. */
export interface ScheduledUpGate {
    /** ECS cluster name (Container Insights must be enabled) */
    readonly clusterName: string;
    /** ECS service name */
    readonly serviceName: string;
}

/** Props for {@link ServiceHealthAlarmsConstruct}. */
export interface ServiceHealthAlarmsConstructProps {
    /** Alarm name prefix, e.g. `<project>-<env>` */
    readonly alarmNamePrefix: string;
    /** Identifier of the service in alarm names */
    readonly serviceId: string;
    /** Target groups the service's tasks are registered in (one or more) */
    readonly targets: readonly ServiceTargetSource[];
    /** AZs of the target groups. AZ-skew alarms are created only when `minTaskCount` is 2 or more. */
    readonly availabilityZones?: readonly string[];
    /** Smallest task count while the service is up */
    readonly minTaskCount: number;
    /** When set, the service-down, AZ-skew and ELB-5xx alarms notify only while the service is scheduled to be up */
    readonly scheduledUpGate?: ScheduledUpGate;
    /** Thresholds */
    readonly thresholds: ServiceHealthThresholds;
    /** Topic that receives ALARM and OK notifications */
    readonly topic: sns.ITopic;
    /** Runbook URL appended to the descriptions of notifying alarms */
    readonly runbookUrl?: string;
}

/**
 * Service health alarms for an ECS service behind one or more ALB target groups.
 *
 * Instead of one alarm per metric, metric alarms are used as inputs and only composite alarms notify:
 *
 * | Notification | Rule |
 * | --- | --- |
 * | service down | any target group has no healthy target (AND scheduled up, when gated) |
 * | partially degraded | any target group has an unhealthy target AND NOT recently down |
 * | AZ skew | one AZ has no healthy target AND NOT recently down (AND scheduled up) |
 * | ELB 5xx | the ALB itself returns 5xx AND NOT recently down (AND scheduled up) |
 * | target 5xx rate | 5xx / requests above the threshold (metric alarm, notifies directly) |
 *
 * "Recently down" is true while there was no healthy target at any minute in the suppression window, so
 * a full outage sends one "service down" notification instead of a burst of follow-on alarms, including
 * the ones that keep firing for a few minutes after the service has recovered.
 */
export class ServiceHealthAlarmsConstruct extends Construct {
    /** Alarms that send notifications (composite and metric alarms). */
    public readonly notifyingAlarms: cloudwatch.IAlarm[] = [];

    private readonly action: cloudwatchActions.SnsAction;
    private readonly props: ServiceHealthAlarmsConstructProps;

    /** Creates the input alarms and the notifying composite alarms. */
    constructor(scope: Construct, id: string, props: ServiceHealthAlarmsConstructProps) {
        super(scope, id);
        validateProps(props);
        this.props = props;
        this.action = new cloudwatchActions.SnsAction(props.topic);

        const t = props.thresholds;
        const isAlarm = (alarm: cloudwatch.IAlarm): cloudwatch.IAlarmRule =>
            cloudwatch.AlarmRule.fromAlarm(alarm, cloudwatch.AlarmState.ALARM);

        const scheduledUp = props.scheduledUpGate ? isAlarm(this.createScheduledUpAlarm(props.scheduledUpGate)) : undefined;
        const duringScheduledUp = (rule: cloudwatch.IAlarmRule): cloudwatch.IAlarmRule =>
            scheduledUp ? cloudwatch.AlarmRule.allOf(rule, scheduledUp) : rule;

        const noHealthyRules: cloudwatch.IAlarmRule[] = [];
        const unhealthyRules: cloudwatch.IAlarmRule[] = [];
        const recentlyNoHealthyRules: cloudwatch.IAlarmRule[] = [];

        for (const target of props.targets) {
            const dimensions = { LoadBalancer: target.loadBalancerFullName, TargetGroup: target.targetGroupFullName };
            const healthy = albMetric('HealthyHostCount', dimensions, cdk.Duration.minutes(1), 'Minimum');

            // With no registered target HealthyHostCount stops being emitted, so missing data is a breach.
            // When the service is gated by a schedule it is expected to be 0 at night; the composite alarm
            // below adds the "scheduled up" condition, so the input can keep treating missing data as a breach.
            noHealthyRules.push(
                isAlarm(
                    this.metricAlarm(`NoHealthy${target.label}`, ['alb', target.label, 'no-healthy-target'], {
                        metric: healthy,
                        threshold: 1,
                        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
                        evaluationPeriods: t.serviceDownMinutes,
                        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
                        summary: `The ${target.label} target group has no healthy target`,
                        condition: `HealthyHostCount (1-minute minimum) below 1 for ${t.serviceDownMinutes} minutes; missing data counts as breaching`,
                    }),
                ),
            );

            unhealthyRules.push(
                isAlarm(
                    this.metricAlarm(`Unhealthy${target.label}`, ['alb', target.label, 'unhealthy-target'], {
                        metric: albMetric('UnHealthyHostCount', dimensions, cdk.Duration.minutes(1), 'Maximum'),
                        threshold: 0,
                        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                        evaluationPeriods: t.unhealthyMinutes,
                        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
                        summary: `The ${target.label} target group has an unhealthy target`,
                        condition: `UnHealthyHostCount (1-minute maximum) above 0 for ${t.unhealthyMinutes} minutes`,
                    }),
                ),
            );

            // Suppression input: ALARM if HealthyHostCount was below 1 at any minute within the window.
            // FILL(…, 0) turns the minutes without data (no registered target) into 0, so they count.
            recentlyNoHealthyRules.push(
                isAlarm(
                    this.metricAlarm(`RecentlyNoHealthy${target.label}`, ['alb', target.label, 'recently-no-healthy-target'], {
                        metric: new cloudwatch.MathExpression({
                            expression: 'FILL(healthy, 0)',
                            usingMetrics: { healthy },
                            period: cdk.Duration.minutes(1),
                        }),
                        threshold: 1,
                        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
                        evaluationPeriods: t.suppressAfterDownMinutes,
                        datapointsToAlarm: 1,
                        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
                        summary: `The ${target.label} target group had no healthy target within the last ${t.suppressAfterDownMinutes} minutes`,
                        condition: `FILL(HealthyHostCount, 0) below 1 in at least 1 of the last ${t.suppressAfterDownMinutes} minutes`,
                    }),
                ),
            );

            this.createTarget5xxRateAlarm(target, dimensions);
        }

        const recentlyDown = cloudwatch.AlarmRule.anyOf(...recentlyNoHealthyRules);
        const notRecentlyDown = cloudwatch.AlarmRule.not(recentlyDown);

        this.compositeAlarm('ServiceDown', ['ecs', props.serviceId, 'service-down'], {
            rule: duringScheduledUp(cloudwatch.AlarmRule.anyOf(...noHealthyRules)),
            summary: `Service ${props.serviceId} has no healthy target${scheduledUp ? ' during its scheduled hours' : ''}`,
            condition: `Any target group: no healthy target for ${t.serviceDownMinutes} minutes${scheduledUp ? ', while the service is scheduled up' : ''}`,
            firstResponse: 'Check the ECS service events and the stopped tasks\' stop reasons',
        });

        this.compositeAlarm('PartiallyDegraded', ['ecs', props.serviceId, 'partially-degraded'], {
            rule: cloudwatch.AlarmRule.allOf(cloudwatch.AlarmRule.anyOf(...unhealthyRules), notRecentlyDown),
            summary: `Service ${props.serviceId} has an unhealthy target, but it is not fully down`,
            condition: `Any target group: unhealthy target for ${t.unhealthyMinutes} minutes, and no full outage within the last ${t.suppressAfterDownMinutes} minutes`,
            firstResponse: 'Check which tasks fail the health check and their container logs',
        });

        this.createAzSkewAlarms(duringScheduledUp, notRecentlyDown);
        this.createElb5xxAlarms(duringScheduledUp, notRecentlyDown);
    }

    /** "Scheduled up": the desired task count has been 1 or more for the configured minutes. Never notifies. */
    private createScheduledUpAlarm(gate: ScheduledUpGate): cloudwatch.Alarm {
        const minutes = this.props.thresholds.scheduledUpMinutes;
        return this.metricAlarm('ScheduledUp', ['ecs', this.props.serviceId, 'scheduled-up'], {
            metric: new cloudwatch.Metric({
                namespace: 'ECS/ContainerInsights',
                metricName: 'DesiredTaskCount',
                dimensionsMap: { ClusterName: gate.clusterName, ServiceName: gate.serviceName },
                period: cdk.Duration.minutes(1),
                statistic: 'Minimum',
            }),
            threshold: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            evaluationPeriods: minutes,
            datapointsToAlarm: minutes,
            // Container Insights stops emitting while the service is scaled to zero: missing means "not scheduled up".
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            summary: `Service ${this.props.serviceId} is in its scheduled hours`,
            condition: `DesiredTaskCount (1-minute minimum) at least 1 for ${minutes} consecutive minutes. ALARM here means "scheduled up", not a failure`,
        });
    }

    /** 5xx share of requests per target group. Below the minimum request count the rate is 0. */
    private createTarget5xxRateAlarm(target: ServiceTargetSource, dimensions: Record<string, string>): void {
        const t = this.props.thresholds;
        const period = cdk.Duration.minutes(5);
        const alarm = this.metricAlarm(`Target5xxRate${target.label}`, ['alb', target.label, 'target-5xx-rate'], {
            metric: new cloudwatch.MathExpression({
                expression: `IF(requests >= ${t.target5xxMinimumRequests}, 100 * FILL(target5xx, 0) / requests, 0)`,
                usingMetrics: {
                    requests: albMetric('RequestCount', dimensions, period, 'Sum'),
                    target5xx: albMetric('HTTPCode_Target_5XX_Count', dimensions, period, 'Sum'),
                },
                period,
                label: 'Target 5xx rate (%)',
            }),
            threshold: t.target5xxRatePercent,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            evaluationPeriods: t.target5xxEvaluationPeriods,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            summary: `The ${target.label} targets return 5xx for more than ${t.target5xxRatePercent}% of requests`,
            condition: `100 * HTTPCode_Target_5XX_Count / RequestCount above ${t.target5xxRatePercent}% for ${t.target5xxEvaluationPeriods} x 5 minutes (rate is 0 below ${t.target5xxMinimumRequests} requests)`,
            firstResponse: 'Check the application logs for errors and recent deployments',
        });
        this.notify(alarm);
    }

    /** Per-AZ "no healthy target" while the service should run in every AZ. */
    private createAzSkewAlarms(
        duringScheduledUp: (rule: cloudwatch.IAlarmRule) => cloudwatch.IAlarmRule,
        notRecentlyDown: cloudwatch.IAlarmRule,
    ): void {
        const azs = this.props.availabilityZones ?? [];
        if (azs.length === 0 || this.props.minTaskCount < 2) {
            return;
        }
        const minutes = this.props.thresholds.azSkewMinutes;
        // Tasks are registered in every target group, so one target group is enough to see the AZ spread.
        const target = this.props.targets[0];
        azs.forEach((az, index) => {
            const input = this.metricAlarm(`AzNoHealthy${index}`, ['alb', target.label, az, 'no-healthy-target'], {
                metric: albMetric(
                    'HealthyHostCount',
                    {
                        LoadBalancer: target.loadBalancerFullName,
                        TargetGroup: target.targetGroupFullName,
                        AvailabilityZone: az,
                    },
                    cdk.Duration.minutes(1),
                    'Minimum',
                ),
                threshold: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
                evaluationPeriods: minutes,
                datapointsToAlarm: minutes,
                // An AZ without a registered target emits no data at all, so missing data is a breach.
                treatMissingData: cloudwatch.TreatMissingData.BREACHING,
                summary: `The ${target.label} target group has no healthy target in ${az}`,
                condition: `HealthyHostCount in ${az} (1-minute minimum) below 1 for ${minutes} minutes; missing data counts as breaching`,
            });
            this.compositeAlarm(`AzSkew${index}`, ['ecs', this.props.serviceId, az, 'az-skew'], {
                rule: cloudwatch.AlarmRule.allOf(
                    duringScheduledUp(cloudwatch.AlarmRule.fromAlarm(input, cloudwatch.AlarmState.ALARM)),
                    notRecentlyDown,
                ),
                summary: `Service ${this.props.serviceId} has no healthy task in ${az}: it has lost AZ redundancy, but it is not down`,
                condition: `No healthy target in ${az} for ${minutes} minutes, and no full outage within the last ${this.props.thresholds.suppressAfterDownMinutes} minutes`,
                firstResponse: 'Check the service events for placement failures and the subnets of that AZ',
            });
        });
    }

    /** 5xx that the ALB itself returns (no target, all targets unhealthy), once per load balancer. */
    private createElb5xxAlarms(
        duringScheduledUp: (rule: cloudwatch.IAlarmRule) => cloudwatch.IAlarmRule,
        notRecentlyDown: cloudwatch.IAlarmRule,
    ): void {
        const t = this.props.thresholds;
        const seen = new Set<string>();
        for (const target of this.props.targets) {
            if (seen.has(target.loadBalancerFullName)) {
                continue;
            }
            seen.add(target.loadBalancerFullName);
            const period = cdk.Duration.minutes(5);
            // Without 5xx no data point is emitted and the alarm would stay on the last value; FILL clears it.
            const input = this.metricAlarm(`Elb5xx${target.label}`, ['alb', target.label, 'elb-5xx-count'], {
                metric: new cloudwatch.MathExpression({
                    expression: 'FILL(elb5xx, 0)',
                    usingMetrics: {
                        elb5xx: albMetric('HTTPCode_ELB_5XX_Count', { LoadBalancer: target.loadBalancerFullName }, period, 'Sum'),
                    },
                    period,
                }),
                threshold: t.elb5xxCount,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                evaluationPeriods: 1,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
                summary: `The ${target.label} ALB returned more than ${t.elb5xxCount} 5xx itself in 5 minutes`,
                condition: `FILL(HTTPCode_ELB_5XX_Count, 0) above ${t.elb5xxCount} in one 5-minute period`,
            });
            this.compositeAlarm(`Elb5xxNotify${target.label}`, ['alb', target.label, 'elb-5xx'], {
                rule: cloudwatch.AlarmRule.allOf(
                    duringScheduledUp(cloudwatch.AlarmRule.fromAlarm(input, cloudwatch.AlarmState.ALARM)),
                    notRecentlyDown,
                ),
                summary: `The ${target.label} ALB returns 5xx itself while the service is not down`,
                condition: `HTTPCode_ELB_5XX_Count above ${t.elb5xxCount} in 5 minutes, and no full outage within the last ${t.suppressAfterDownMinutes} minutes`,
                firstResponse: 'Check the ALB access logs for the 5xx reason (e.g. 502 from closed connections, 504 timeouts)',
            });
        }
    }

    /** Create a named metric alarm. Without `firstResponse` it is marked as a composite-alarm input. */
    private metricAlarm(
        id: string,
        nameParts: string[],
        props: Omit<cloudwatch.AlarmProps, 'alarmName' | 'alarmDescription'> & {
            readonly summary: string;
            readonly condition: string;
            readonly firstResponse?: string;
        },
    ): cloudwatch.Alarm {
        const { summary, condition, firstResponse, ...alarmProps } = props;
        return new cloudwatch.Alarm(this, id, {
            ...alarmProps,
            alarmName: alarmName(this.props.alarmNamePrefix, ...nameParts),
            alarmDescription: alarmDescription({
                summary,
                condition,
                firstResponse,
                runbookUrl: this.props.runbookUrl,
                internalOnly: firstResponse === undefined,
            }),
        });
    }

    /** Create a named composite alarm that notifies on ALARM and OK. */
    private compositeAlarm(
        id: string,
        nameParts: string[],
        props: { readonly rule: cloudwatch.IAlarmRule; readonly summary: string; readonly condition: string; readonly firstResponse: string },
    ): void {
        const alarm = new cloudwatch.CompositeAlarm(this, id, {
            compositeAlarmName: alarmName(this.props.alarmNamePrefix, ...nameParts),
            alarmRule: props.rule,
            alarmDescription: alarmDescription({
                summary: props.summary,
                condition: props.condition,
                firstResponse: props.firstResponse,
                runbookUrl: this.props.runbookUrl,
            }),
        });
        this.notify(alarm);
    }

    /** Send ALARM and OK to the topic. */
    private notify(alarm: cloudwatch.AlarmBase): void {
        alarm.addAlarmAction(this.action);
        alarm.addOkAction(this.action);
        this.notifyingAlarms.push(alarm);
    }
}

/** ALB metric in the `AWS/ApplicationELB` namespace. */
function albMetric(
    metricName: string,
    dimensionsMap: Record<string, string>,
    period: cdk.Duration,
    statistic: string,
): cloudwatch.Metric {
    return new cloudwatch.Metric({ namespace: 'AWS/ApplicationELB', metricName, dimensionsMap, period, statistic });
}

/** Reject props that would create alarms that never or always fire. */
function validateProps(props: ServiceHealthAlarmsConstructProps): void {
    if (props.targets.length === 0) {
        throw new Error('ServiceHealthAlarmsConstruct: targets must contain at least one target group');
    }
    const labels = props.targets.map((target) => target.label);
    if (new Set(labels).size !== labels.length) {
        throw new Error('ServiceHealthAlarmsConstruct: target labels must be unique');
    }
    if (!Number.isInteger(props.minTaskCount) || props.minTaskCount < 1) {
        throw new Error('ServiceHealthAlarmsConstruct: minTaskCount must be an integer of 1 or more');
    }
    const t = props.thresholds;
    const minutes: [string, number][] = [
        ['serviceDownMinutes', t.serviceDownMinutes],
        ['unhealthyMinutes', t.unhealthyMinutes],
        ['suppressAfterDownMinutes', t.suppressAfterDownMinutes],
        ['azSkewMinutes', t.azSkewMinutes],
        ['scheduledUpMinutes', t.scheduledUpMinutes],
        ['target5xxEvaluationPeriods', t.target5xxEvaluationPeriods],
    ];
    for (const [name, value] of minutes) {
        // Alarms on 1-minute periods can evaluate at most 1 day; keep the inputs well below that.
        if (!Number.isInteger(value) || value < 1 || value > 60) {
            throw new Error(`thresholds.${name}: an integer from 1 to 60 is required (got ${value})`);
        }
    }
    if (t.suppressAfterDownMinutes < t.serviceDownMinutes) {
        throw new Error('thresholds.suppressAfterDownMinutes must be at least thresholds.serviceDownMinutes');
    }
    if (t.target5xxRatePercent <= 0 || t.target5xxRatePercent >= 100) {
        throw new Error('thresholds.target5xxRatePercent: a value between 0 and 100 (exclusive) is required');
    }
    if (t.target5xxMinimumRequests < 1 || t.elb5xxCount < 0) {
        throw new Error('thresholds.target5xxMinimumRequests must be 1 or more and thresholds.elb5xxCount 0 or more');
    }
}
