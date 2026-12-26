import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as targets from 'aws-cdk-lib/aws-scheduler-targets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { OneTimeReminderParams, WeekdayCronParams } from 'lib/types';

/** Props for {@link EventBridgeSchedulerBasicsStack}. */
export interface EventBridgeSchedulerBasicsStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/** Python handler of the sample job. It only logs what Scheduler passed in. */
const JOB_HANDLER = `
import json
import logging

logger = logging.getLogger()
logger.setLevel(logging.INFO)


def handler(event, context):
    # The input is the JSON built in the schedule target, with the <aws.scheduler.*> context
    # attributes already replaced by Scheduler (scheduled time, execution id, attempt number).
    logger.info("scheduled job: %s", json.dumps(event))
    if event.get("fail"):
        # Lets you test the Lambda on-failure destination by invoking the function with {"fail": true}
        raise RuntimeError("requested failure")
    return {"job": event.get("job"), "scheduledTime": event.get("scheduledTime")}
`;

/**
 * EventBridge Scheduler basics: a cron schedule in a local time zone, a rate schedule, a one-time `at()` schedule,
 * a schedule group, a flexible time window, a retry policy with a dead-letter queue, a templated target without
 * Lambda (SNS) and a universal target (`ec2:stopInstances`), with alarms on the dead-letter queues.
 */
export class EventBridgeSchedulerBasicsStack extends cdk.Stack {
    /** The schedule group that holds every schedule of this stack */
    public readonly scheduleGroup: scheduler.IScheduleGroup;
    /** Dead-letter queue shared by the schedule targets */
    public readonly deadLetterQueue: sqs.IQueue;

    /** Creates the topic, the job function, the schedule group, the schedules and the alarms. */
    constructor(scope: Construct, id: string, props: EventBridgeSchedulerBasicsStackProps) {
        super(scope, id, props);
        const p = props.params.scheduler;
        const prefix = `${props.project}-${props.environment}`;
        const timeZone = cdk.TimeZone.of(p.timeZone);

        // ---------------------------------------------------------------- notifications
        // CloudWatch alarms can publish to an encrypted topic only with a customer managed key whose policy allows them.
        const topicKey = new kms.Key(this, 'NotificationTopicKey', {
            alias: `alias/${prefix}-scheduler-notifications`,
            description: 'Encrypts the scheduler notification topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        topicKey.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarms',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                resources: ['*'],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        const topic = new sns.Topic(this, 'NotificationTopic', {
            topicName: `${prefix}-scheduler-notifications`,
            displayName: `${prefix} scheduler notifications`,
            masterKey: topicKey,
            enforceSSL: true,
        });
        // `enforceSSL` creates a topic policy, which replaces the default policy that let this account's alarms publish.
        topic.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsPublish',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['sns:Publish'],
                resources: [topic.topicArn],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        if (p.notificationEmail) {
            topic.addSubscription(new subscriptions.EmailSubscription(p.notificationEmail));
        }

        // ---------------------------------------------------------------- dead-letter queues
        // Events that Scheduler could not deliver after the retry policy end up here (one queue for all targets).
        this.deadLetterQueue = new sqs.Queue(this, 'ScheduleDeadLetterQueue', {
            queueName: `${prefix}-schedule-dlq`,
            // SSE-SQS: the scheduler roles need only sqs:SendMessage. With a customer managed key they would
            // also need kms:GenerateDataKey/Decrypt on it.
            encryption: sqs.QueueEncryption.SQS_MANAGED,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(14),
        });
        // Failures inside the function (after Scheduler handed the event over) are reported by Lambda, not by Scheduler.
        const functionFailureQueue = new sqs.Queue(this, 'JobFailureQueue', {
            queueName: `${prefix}-job-failure`,
            encryption: sqs.QueueEncryption.SQS_MANAGED,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(14),
        });

        // ---------------------------------------------------------------- job function
        const jobLogGroup = new logs.LogGroup(this, 'JobLogGroup', {
            logGroupName: `/aws/lambda/${prefix}-scheduled-job`,
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const jobRole = new iam.Role(this, 'JobRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Execution role of the scheduled job function',
        });
        jobLogGroup.grants.write(jobRole);
        const jobFunction = new lambda.Function(this, 'JobFunction', {
            functionName: `${prefix}-scheduled-job`,
            description: 'Sample job started by EventBridge Scheduler',
            runtime: lambda.Runtime.PYTHON_3_14,
            handler: 'index.handler',
            code: lambda.Code.fromInline(JOB_HANDLER),
            memorySize: 128,
            timeout: cdk.Duration.seconds(30),
            role: jobRole,
            logGroup: jobLogGroup,
            onFailure: new destinations.SqsDestination(functionFailureQueue),
            retryAttempts: 2,
        });

        // ---------------------------------------------------------------- schedule group
        // A group gives the schedules one place for tags, metrics (per group) and IAM scoping (aws:SourceArn).
        this.scheduleGroup = new scheduler.ScheduleGroup(this, 'ScheduleGroup', {
            scheduleGroupName: `${prefix}-schedules`,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        const schedules: scheduler.Schedule[] = [];

        // 1) cron in the local time zone -> Lambda, with a flexible window, a short retry policy and the DLQ
        const daily = p.dailyReport;
        schedules.push(new scheduler.Schedule(this, 'DailyReportSchedule', {
            scheduleName: `${prefix}-daily-report`,
            description: `Daily report at ${pad(daily.hour)}:${pad(daily.minute)} ${p.timeZone} (${daily.weekDay})`,
            scheduleGroup: this.scheduleGroup,
            schedule: cronExpression(daily, timeZone),
            timeWindow:
                daily.flexibleWindowMinutes > 0
                    ? scheduler.TimeWindow.flexible(cdk.Duration.minutes(daily.flexibleWindowMinutes))
                    : scheduler.TimeWindow.off(),
            target: new targets.LambdaInvoke(jobFunction, {
                input: scheduler.ScheduleTargetInput.fromObject({
                    job: 'daily-report',
                    scheduledTime: scheduler.ContextAttribute.scheduledTime,
                    executionId: scheduler.ContextAttribute.executionId,
                    attemptNumber: scheduler.ContextAttribute.attemptNumber,
                }),
                retryAttempts: daily.retryAttempts,
                maxEventAge: cdk.Duration.minutes(daily.maxEventAgeMinutes),
                deadLetterQueue: this.deadLetterQueue,
            }),
        }));

        // 2) rate -> the same Lambda. Rate schedules count from the time the schedule was created, not from the clock.
        schedules.push(new scheduler.Schedule(this, 'HeartbeatSchedule', {
            scheduleName: `${prefix}-heartbeat`,
            description: `Heartbeat every ${p.heartbeat.rateMinutes} minutes`,
            scheduleGroup: this.scheduleGroup,
            schedule: scheduler.ScheduleExpression.rate(cdk.Duration.minutes(p.heartbeat.rateMinutes)),
            enabled: p.heartbeat.enabled,
            target: new targets.LambdaInvoke(jobFunction, {
                input: scheduler.ScheduleTargetInput.fromObject({
                    job: 'heartbeat',
                    scheduledTime: scheduler.ContextAttribute.scheduledTime,
                }),
                // A missed heartbeat is worthless a few minutes later: retry briefly, then dead-letter it.
                retryAttempts: 2,
                maxEventAge: cdk.Duration.minutes(5),
                deadLetterQueue: this.deadLetterQueue,
            }),
        }));

        // 3) one-time at() -> SNS, no Lambda in between (templated target)
        if (p.oneTimeReminder) {
            schedules.push(new scheduler.Schedule(this, 'OneTimeReminderSchedule', {
                scheduleName: `${prefix}-one-time-reminder`,
                description: `One-time reminder at ${p.oneTimeReminder.at} ${p.timeZone}`,
                scheduleGroup: this.scheduleGroup,
                schedule: atExpression(p.oneTimeReminder, timeZone),
                target: new targets.SnsPublish(topic, {
                    input: scheduler.ScheduleTargetInput.fromText(p.oneTimeReminder.message),
                    deadLetterQueue: this.deadLetterQueue,
                }),
            }));
        }

        // 4) universal target: call ec2:stopInstances directly, no Lambda
        if (p.stopInstances) {
            const stop = p.stopInstances;
            schedules.push(new scheduler.Schedule(this, 'StopInstancesSchedule', {
                scheduleName: `${prefix}-stop-instances`,
                description: `Stop instances tagged ${stop.tagKey}=${stop.tagValue} at ${pad(stop.hour)}:${pad(stop.minute)} ${p.timeZone}`,
                scheduleGroup: this.scheduleGroup,
                schedule: cronExpression(stop, timeZone),
                target: new targets.Universal({
                    service: 'ec2',
                    action: 'stopInstances',
                    // The input is the API request itself, with the SDK's PascalCase parameter names.
                    input: scheduler.ScheduleTargetInput.fromObject({ InstanceIds: stop.instanceIds }),
                    // Without policyStatements the role gets ec2:StopInstances on "*". The tag condition makes the
                    // tag the real guard: an instance ID added by mistake cannot be stopped unless it is tagged.
                    policyStatements: [
                        new iam.PolicyStatement({
                            actions: ['ec2:StopInstances'],
                            resources: [this.formatArn({ service: 'ec2', resource: 'instance', resourceName: '*' })],
                            conditions: { StringEquals: { [`aws:ResourceTag/${stop.tagKey}`]: stop.tagValue } },
                        }),
                    ],
                    retryAttempts: 3,
                    maxEventAge: cdk.Duration.hours(1),
                    deadLetterQueue: this.deadLetterQueue,
                }),
            }));
        }

        // With an explicit scheduleGroupName the schedules reference the group by a literal name, not by Ref, so
        // CloudFormation would not order them after the group. The generated roles happen to reference the group ARN,
        // but an explicit dependency keeps the order when you bring your own role.
        for (const schedule of schedules) {
            schedule.node.addDependency(this.scheduleGroup);
        }

        // ---------------------------------------------------------------- alarms
        const alarmAction = new cwActions.SnsAction(topic);
        const queueAlarm = (alarmId: string, queue: sqs.IQueue, what: string): void => {
            const alarm = new cloudwatch.Alarm(this, alarmId, {
                alarmName: `${prefix}-${alarmId.replace(/Alarm$/, '').replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()}`,
                alarmDescription: `${what} Inspect the messages in ${queue.queueName}, fix the cause and redrive or delete them.`,
                metric: queue.metricApproximateNumberOfMessagesVisible({
                    period: cdk.Duration.minutes(5),
                    statistic: cloudwatch.Stats.MAXIMUM,
                }),
                threshold: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
                evaluationPeriods: 1,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            });
            alarm.addAlarmAction(alarmAction);
            alarm.addOkAction(alarmAction);
        };
        queueAlarm('ScheduleDlqDepthAlarm', this.deadLetterQueue, 'EventBridge Scheduler could not deliver a scheduled event to its target.');
        queueAlarm('JobFailureDepthAlarm', functionFailureQueue, 'The scheduled job function failed after its retries.');

        // If Scheduler cannot even write to the DLQ (e.g. a queue policy or KMS problem), the event is lost silently.
        const lostAlarm = new cloudwatch.Alarm(this, 'DlqDeliveryFailedAlarm', {
            alarmName: `${prefix}-schedule-dlq-delivery-failed`,
            alarmDescription: 'EventBridge Scheduler failed to send an undeliverable event to the dead-letter queue: the event is lost.',
            metric: this.scheduleGroup.metricFailedToBeSentToDLQ(undefined, {
                period: cdk.Duration.minutes(5),
                statistic: cloudwatch.Stats.SUM,
            }),
            threshold: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            evaluationPeriods: 1,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        lostAlarm.addAlarmAction(alarmAction);

        new cdk.CfnOutput(this, 'ScheduleGroupName', { value: this.scheduleGroup.scheduleGroupName });
        new cdk.CfnOutput(this, 'DeadLetterQueueUrl', { value: this.deadLetterQueue.queueUrl });
        new cdk.CfnOutput(this, 'JobFunctionName', { value: jobFunction.functionName });
        new cdk.CfnOutput(this, 'NotificationTopicArn', { value: topic.topicArn });
    }
}

/** Zero-pads an hour or minute to two digits. */
function pad(n: number): string {
    return n.toString().padStart(2, '0');
}

/** cron(m h ? * weekDay *) evaluated in the given time zone */
function cronExpression(c: WeekdayCronParams, timeZone: cdk.TimeZone): scheduler.ScheduleExpression {
    return scheduler.ScheduleExpression.cron({
        minute: c.minute.toString(),
        hour: c.hour.toString(),
        weekDay: c.weekDay,
        timeZone,
    });
}

/**
 * at(...) for a local wall-clock time.
 *
 * `ScheduleExpression.at(date, timeZone)` writes `date.toISOString()` (the UTC wall clock) and then labels it with
 * `timeZone`. `new Date('2027-01-15T10:00:00+09:00')` with Asia/Tokyo would therefore become
 * `at(2027-01-15T01:00:00)` in Asia/Tokyo, nine hours early. Parsing the local wall clock as if it were UTC keeps the
 * digits as written, and Scheduler interprets them in `timeZone`.
 */
function atExpression(r: OneTimeReminderParams, timeZone: cdk.TimeZone): scheduler.ScheduleExpression {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(r.at)) {
        throw new Error(`oneTimeReminder.at must be a local time "YYYY-MM-DDThh:mm:ss" without offset, got: ${r.at}`);
    }
    return scheduler.ScheduleExpression.at(new Date(`${r.at}Z`), timeZone);
}
