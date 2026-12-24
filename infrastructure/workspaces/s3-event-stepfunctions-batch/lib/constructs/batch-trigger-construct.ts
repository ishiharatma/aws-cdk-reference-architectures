import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

/** Props for {@link BatchTriggerConstruct}. */
export interface BatchTriggerConstructProps {
    readonly prefix: string;
    readonly bucket: s3.IBucket;
    readonly inboundPrefix: string;
    readonly stateMachine: sfn.IStateMachine;
    readonly maxEventAgeMinutes: number;
    readonly expectedArrivalHours?: number;
    readonly topic: sns.ITopic;
}

/**
 * Starts the workflow for every object created under the inbound prefix, and alarms when a run fails,
 * times out, cannot be started, or (optionally) when no file arrived in the expected window.
 */
export class BatchTriggerConstruct extends Construct {
    /** Dead-letter queue of the EventBridge rule */
    public readonly deadLetterQueue: sqs.IQueue;

    /** Creates the rule, the DLQ and the alarms. */
    constructor(scope: Construct, id: string, props: BatchTriggerConstructProps) {
        super(scope, id);

        const deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
            queueName: `${props.prefix}-batch-trigger-dlq`,
            encryption: sqs.QueueEncryption.SQS_MANAGED,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(14),
        });
        this.deadLetterQueue = deadLetterQueue;

        new events.Rule(this, 'ObjectCreatedRule', {
            ruleName: `${props.prefix}-batch-trigger`,
            description: 'Start the batch workflow for each object created under the inbound prefix',
            eventPattern: {
                source: ['aws.s3'],
                detailType: ['Object Created'],
                detail: {
                    bucket: { name: [props.bucket.bucketName] },
                    object: { key: [{ prefix: props.inboundPrefix }] },
                },
            },
            targets: [
                new targets.SfnStateMachine(props.stateMachine, {
                    input: events.RuleTargetInput.fromObject({
                        bucket: events.EventField.fromPath('$.detail.bucket.name'),
                        key: events.EventField.fromPath('$.detail.object.key'),
                        size: events.EventField.fromPath('$.detail.object.size'),
                        eventId: events.EventField.eventId,
                    }),
                    deadLetterQueue,
                    retryAttempts: 10,
                    maxEventAge: cdk.Duration.minutes(props.maxEventAgeMinutes),
                }),
            ],
        });

        const action = new cloudwatchActions.SnsAction(props.topic);
        const alarm = (alarmId: string, name: string, description: string, alarmProps: Omit<cloudwatch.AlarmProps, 'alarmName' | 'alarmDescription'>): void => {
            const created = new cloudwatch.Alarm(this, alarmId, {
                ...alarmProps,
                alarmName: `${props.prefix}-batch-${name}`,
                alarmDescription: description,
            });
            created.addAlarmAction(action);
            created.addOkAction(action);
        };
        const sfnMetric = (metricName: string, period: cdk.Duration): cloudwatch.Metric =>
            new cloudwatch.Metric({
                namespace: 'AWS/States',
                metricName,
                dimensionsMap: { StateMachineArn: props.stateMachine.stateMachineArn },
                period,
                statistic: 'Sum',
            });

        alarm('ExecutionsFailedAlarm', 'failed', 'A batch run failed (the command failed or was cancelled). Check the execution and the Run Command output.', {
            metric: sfnMetric('ExecutionsFailed', cdk.Duration.minutes(5)),
            threshold: 0,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            evaluationPeriods: 1,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        alarm('ExecutionsTimedOutAlarm', 'timed-out', 'A batch run exceeded the execution timeout. Check whether the command is still running on the batch server.', {
            metric: sfnMetric('ExecutionsTimedOut', cdk.Duration.minutes(5)),
            threshold: 0,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            evaluationPeriods: 1,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        alarm('DeadLetterAlarm', 'not-started', 'EventBridge could not start a batch run and left the event in the DLQ. The file arrived but was not processed.', {
            metric: deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(5), statistic: 'Maximum' }),
            threshold: 0,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            evaluationPeriods: 1,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });

        if (props.expectedArrivalHours !== undefined) {
            const hours = props.expectedArrivalHours;
            if (!Number.isInteger(hours) || hours < 1 || hours > 24) {
                throw new Error('expectedArrivalHours: an integer from 1 to 24 is required');
            }
            // No execution started means no file arrived. Missing data is a breach: with no file there is no data point.
            alarm('NoArrivalAlarm', 'no-arrival', `No file arrived under the inbound prefix for ${hours} hours. Check the sending side.`, {
                metric: sfnMetric('ExecutionsStarted', cdk.Duration.hours(1)),
                threshold: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
                evaluationPeriods: hours,
                datapointsToAlarm: hours,
                treatMissingData: cloudwatch.TreatMissingData.BREACHING,
            });
        }
    }
}
