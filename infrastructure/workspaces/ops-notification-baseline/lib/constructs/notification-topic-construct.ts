import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

/** Props for {@link NotificationTopicConstruct}. */
export interface NotificationTopicConstructProps {
    /** Prefix of the resource names, e.g. `example-dev` */
    readonly namePrefix: string;
    /** Optional e-mail address subscribed to the topic */
    readonly notificationEmail?: string;
}

/**
 * KMS-encrypted SNS topic that EventBridge and CloudWatch alarms can publish to, the dead-letter queue of the
 * EventBridge targets and an alarm on that queue.
 */
export class NotificationTopicConstruct extends Construct {
    /** Topic that receives every notification */
    public readonly topic: sns.ITopic;
    /** Customer managed key of the topic */
    public readonly key: kms.IKey;
    /** Dead-letter queue of the EventBridge rule targets */
    public readonly deadLetterQueue: sqs.IQueue;
    /** Alarm on undelivered events in the dead-letter queue */
    public readonly deadLetterAlarm: cloudwatch.IAlarm;

    /** Creates the key, the topic, the dead-letter queue and its alarm. */
    constructor(scope: Construct, id: string, props: NotificationTopicConstructProps) {
        super(scope, id);
        const account = cdk.Stack.of(this).account;

        // EventBridge and CloudWatch alarms can publish to an encrypted topic only with a customer managed key
        // whose policy lets them use it: the AWS managed key for SNS (alias/aws/sns) cannot be shared with them.
        const key = new kms.Key(this, 'TopicKey', {
            alias: `alias/${props.namePrefix}-ops-notification`,
            description: 'Encrypts the operations notification topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        for (const service of ['events.amazonaws.com', 'cloudwatch.amazonaws.com']) {
            key.addToResourcePolicy(
                new iam.PolicyStatement({
                    sid: `AllowPublishFrom${service.split('.')[0]}`,
                    principals: [new iam.ServicePrincipal(service)],
                    actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                    resources: ['*'],
                    conditions: { StringEquals: { 'aws:SourceAccount': account } },
                }),
            );
        }

        const topic = new sns.Topic(this, 'Topic', {
            topicName: `${props.namePrefix}-ops-notification`,
            displayName: `${props.namePrefix} operations`,
            masterKey: key,
            enforceSSL: true,
        });
        // `enforceSSL` creates a topic policy, which replaces the default policy. The EventBridge targets add their
        // own `sns:Publish` statement for events.amazonaws.com, but nothing adds one for CloudWatch alarms: without
        // this statement the dead-letter alarm below could never publish.
        topic.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsPublish',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['sns:Publish'],
                resources: [topic.topicArn],
                conditions: { StringEquals: { 'aws:SourceAccount': account } },
            }),
        );
        if (props.notificationEmail) {
            topic.addSubscription(new subscriptions.EmailSubscription(props.notificationEmail));
        }

        // SQS-managed encryption: EventBridge can write to it without a key policy.
        const deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
            queueName: `${props.namePrefix}-ops-notification-dlq`,
            encryption: sqs.QueueEncryption.SQS_MANAGED,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(14),
        });

        // A message here means a notification was lost (e.g. the topic or key policy stopped allowing EventBridge).
        // The alarm uses the same topic, so it also tells you when only the EventBridge side is broken.
        const deadLetterAlarm = new cloudwatch.Alarm(this, 'DeadLetterAlarm', {
            alarmName: `${props.namePrefix}-ops-notification-dlq-not-empty`,
            alarmDescription:
                'EventBridge could not deliver an operations notification to SNS. Read the message attributes ' +
                '(ERROR_CODE, ERROR_MESSAGE) in the dead-letter queue, fix the cause, then redrive or purge the queue.',
            metric: deadLetterQueue.metricApproximateNumberOfMessagesVisible({
                period: cdk.Duration.minutes(5),
                statistic: 'Maximum',
            }),
            threshold: 1,
            evaluationPeriods: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        deadLetterAlarm.addAlarmAction(new cwActions.SnsAction(topic));
        this.key = key;
        this.topic = topic;
        this.deadLetterQueue = deadLetterQueue;
        this.deadLetterAlarm = deadLetterAlarm;
    }
}
