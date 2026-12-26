import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { ReplicationAlarmParams } from 'lib/types';

/** Props for {@link ReplicationAlarmsConstruct}. */
export interface ReplicationAlarmsConstructProps {
    readonly prefix: string;
    readonly sourceBucketName: string;
    readonly destinationBucketName: string;
    readonly ruleId: string;
    readonly alarms: ReplicationAlarmParams;
    readonly notificationEmail?: string;
}

/**
 * Alarms on the S3 replication metrics (published in the source region, AWS/S3 namespace, only when the
 * rule has replication metrics or RTC enabled) and an encrypted SNS topic for the notifications.
 */
export class ReplicationAlarmsConstruct extends Construct {
    /** Topic that receives the alarm notifications */
    public readonly topic: sns.ITopic;
    /** ReplicationLatency alarm */
    public readonly latencyAlarm: cloudwatch.IAlarm;
    /** OperationsFailedReplication alarm */
    public readonly failedOperationsAlarm: cloudwatch.IAlarm;

    /** Creates the topic and the two alarms. */
    constructor(scope: Construct, id: string, props: ReplicationAlarmsConstructProps) {
        super(scope, id);
        const stack = cdk.Stack.of(this);

        // CloudWatch can publish to an encrypted topic only with a customer managed key whose policy allows it.
        const topicKey = new kms.Key(this, 'TopicKey', {
            alias: `alias/${props.prefix}-s3-replication-alarms`,
            description: 'Encrypts the S3 replication alarm topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        topicKey.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarms',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                resources: ['*'],
                conditions: { StringEquals: { 'aws:SourceAccount': stack.account } },
            }),
        );
        const topic = new sns.Topic(this, 'Topic', {
            topicName: `${props.prefix}-s3-replication-alarms`,
            masterKey: topicKey,
            enforceSSL: true,
        });
        // enforceSSL creates a topic policy that replaces the default one, so allow CloudWatch explicitly.
        topic.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsPublish',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['sns:Publish'],
                resources: [topic.topicArn],
                conditions: { StringEquals: { 'aws:SourceAccount': stack.account } },
            }),
        );
        if (props.notificationEmail) {
            topic.addSubscription(new subscriptions.EmailSubscription(props.notificationEmail));
        }

        const dimensionsMap = {
            SourceBucket: props.sourceBucketName,
            DestinationBucket: props.destinationBucketName,
            RuleId: props.ruleId,
        };
        const period = cdk.Duration.minutes(5);

        const latencyAlarm = new cloudwatch.Alarm(this, 'ReplicationLatencyAlarm', {
            alarmName: `${props.prefix}-s3-replication-latency`,
            alarmDescription: `S3 replication from ${props.sourceBucketName} is more than ${props.alarms.latencyThresholdSeconds} s behind.`,
            metric: new cloudwatch.Metric({
                namespace: 'AWS/S3',
                metricName: 'ReplicationLatency',
                dimensionsMap,
                statistic: cloudwatch.Stats.MAXIMUM,
                period,
            }),
            threshold: props.alarms.latencyThresholdSeconds,
            evaluationPeriods: props.alarms.latencyEvaluationPeriods,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            // The metric is only emitted while there is something to replicate.
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });

        const failedOperationsAlarm = new cloudwatch.Alarm(this, 'FailedReplicationAlarm', {
            alarmName: `${props.prefix}-s3-replication-failed-operations`,
            alarmDescription: `S3 replication from ${props.sourceBucketName} failed for some objects (check the role, KMS key and destination).`,
            metric: new cloudwatch.Metric({
                namespace: 'AWS/S3',
                metricName: 'OperationsFailedReplication',
                dimensionsMap,
                statistic: cloudwatch.Stats.SUM,
                period,
            }),
            threshold: props.alarms.failedOperationsThreshold,
            evaluationPeriods: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });

        for (const alarm of [latencyAlarm, failedOperationsAlarm]) {
            alarm.addAlarmAction(new actions.SnsAction(topic));
            alarm.addOkAction(new actions.SnsAction(topic));
        }
        this.topic = topic;
        this.latencyAlarm = latencyAlarm;
        this.failedOperationsAlarm = failedOperationsAlarm;
    }
}
