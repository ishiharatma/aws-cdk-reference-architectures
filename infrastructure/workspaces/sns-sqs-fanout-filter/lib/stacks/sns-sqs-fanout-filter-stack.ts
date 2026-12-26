import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as eventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { SnsSqsFanoutFilterParams } from 'lib/types';

/** Props for {@link SnsSqsFanoutFilterStack}. */
export interface SnsSqsFanoutFilterStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/** Consumer handler: logs each record and reports failed message IDs (partial batch response). */
const CONSUMER_CODE = `
import json
import logging

logger = logging.getLogger()
logger.setLevel(logging.INFO)


def handler(event, context):
    failures = []
    for record in event.get("Records", []):
        try:
            # Raw message delivery: the body is the published message itself, not an SNS envelope
            body = json.loads(record["body"])
            attributes = record.get("messageAttributes", {})
            event_type = attributes.get("eventType", {}).get("stringValue")
            logger.info(json.dumps({"messageId": record["messageId"], "eventType": event_type, "orderId": body.get("orderId")}))
        except Exception:  # noqa: BLE001 - report the message as failed and keep the rest of the batch
            logger.exception("failed to process %s", record["messageId"])
            failures.append({"itemIdentifier": record["messageId"]})
    return {"batchItemFailures": failures}
`;

/** Validates the parameters that CloudFormation would only reject at deploy time. */
export function validateParams(p: SnsSqsFanoutFilterParams): void {
    const q = p.queues;
    for (const [name, days] of [['retentionDays', q.retentionDays], ['dlqRetentionDays', q.dlqRetentionDays]] as const) {
        if (days < 1 || days > 14) {
            throw new Error(`queues.${name} must be 1-14 days (got ${days})`);
        }
    }
    if (q.dlqRetentionDays <= q.retentionDays) {
        throw new Error('queues.dlqRetentionDays must be longer than queues.retentionDays');
    }
    if (p.consumer.enabled && q.visibilityTimeoutSeconds < p.consumer.timeoutSeconds * 6) {
        throw new Error(
            `queues.visibilityTimeoutSeconds (${q.visibilityTimeoutSeconds}) must be at least 6 x consumer.timeoutSeconds (${p.consumer.timeoutSeconds})`,
        );
    }
    if (p.topicType === 'FIFO' && p.consumer.enabled && p.consumer.batchSize > 10) {
        throw new Error('consumer.batchSize must be at most 10 for FIFO queues');
    }
    if (p.filters.highValueCurrencies.length === 0) {
        throw new Error('filters.highValueCurrencies must not be empty');
    }
}

/**
 * SNS topic fanned out to three SQS queues. Each subscription has its own filter policy (message attribute
 * scope or message body scope), raw message delivery and a subscription dead-letter queue; each queue also has
 * its own dead-letter queue for messages its consumer cannot process.
 */
export class SnsSqsFanoutFilterStack extends cdk.Stack {
    /** Topic the producers publish to */
    public readonly topic: sns.ITopic;
    /** Customer managed key of the fan-out topic and the alarm topic */
    public readonly topicKey: kms.IKey;
    /** Customer managed key of every queue */
    public readonly queueKey: kms.IKey;
    /** Subscriber queues by name: orders, high-value, audit */
    public readonly queues: Record<string, sqs.IQueue>;
    /** Dead-letter queue of the subscriptions (SNS could not deliver to the queue) */
    public readonly subscriptionDlq: sqs.IQueue;
    /** Topic the alarms notify */
    public readonly alarmTopic: sns.ITopic;
    /** Consumer of the orders queue, when enabled */
    public readonly consumer?: lambda.IFunction;

    /** Creates the key, the topic, the queues, the subscriptions, the optional consumer and the alarms. */
    constructor(scope: Construct, id: string, props: SnsSqsFanoutFilterStackProps) {
        super(scope, id, props);
        const p = props.params.fanout;
        validateParams(p);
        const fifo = p.topicType === 'FIFO';
        const suffix = fifo ? '.fifo' : '';
        const prefix = `${props.project}-${props.environment}`;

        // ---------------------------------------------------------------- Keys
        // Two CMKs. The queue key policy names the topic (aws:SourceArn), so the topic itself cannot use that
        // key: Topic -> Key -> Topic would be a circular dependency. SNS cannot deliver to a queue encrypted with
        // the AWS managed key aws/sqs, because that key policy cannot be changed to let sns.amazonaws.com use it.
        const topicKey = new kms.Key(this, 'TopicKey', {
            alias: `alias/${prefix}-fanout-topic`,
            description: 'Encrypts the fan-out topic and the alarm topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const key = new kms.Key(this, 'QueueKey', {
            alias: `alias/${prefix}-fanout-queues`,
            description: 'Encrypts the subscriber queues and their dead-letter queues',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        this.topicKey = topicKey;
        this.queueKey = key;

        // ---------------------------------------------------------------- Queues
        const queueBase = {
            fifo: fifo || undefined,
            encryption: sqs.QueueEncryption.KMS,
            encryptionMasterKey: key,
            dataKeyReuse: cdk.Duration.minutes(5),
            enforceSSL: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        };

        // Subscription DLQ: messages SNS could not deliver (queue deleted, key policy or queue policy wrong).
        const subscriptionDlq = new sqs.Queue(this, 'SubscriptionDlq', {
            ...queueBase,
            queueName: `${prefix}-fanout-subscription-dlq${suffix}`,
            retentionPeriod: cdk.Duration.days(14),
        });
        this.subscriptionDlq = subscriptionDlq;

        const makeQueue = (name: string): { queue: sqs.Queue; dlq: sqs.Queue } => {
            const idName = name
                .split('-')
                .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
                .join('');
            // Queue DLQ: messages the consumer received maxReceiveCount times without deleting them.
            const dlq = new sqs.Queue(this, `${idName}Dlq`, {
                ...queueBase,
                queueName: `${prefix}-${name}-dlq${suffix}`,
                retentionPeriod: cdk.Duration.days(p.queues.dlqRetentionDays),
            });
            const queue = new sqs.Queue(this, `${idName}Queue`, {
                ...queueBase,
                queueName: `${prefix}-${name}${suffix}`,
                retentionPeriod: cdk.Duration.days(p.queues.retentionDays),
                visibilityTimeout: cdk.Duration.seconds(p.queues.visibilityTimeoutSeconds),
                deadLetterQueue: { queue: dlq, maxReceiveCount: p.queues.maxReceiveCount },
            });
            return { queue, dlq };
        };
        const orders = makeQueue('orders');
        const highValue = makeQueue('high-value');
        const audit = makeQueue('audit');
        this.queues = { orders: orders.queue, 'high-value': highValue.queue, audit: audit.queue };

        // ---------------------------------------------------------------- Topic
        const topic = new sns.Topic(this, 'FanoutTopic', {
            topicName: `${prefix}-fanout${suffix}`,
            displayName: 'Fan-out topic',
            masterKey: topicKey,
            enforceSSL: true,
            fifo: fifo || undefined,
            contentBasedDeduplication: fifo || undefined,
        });
        this.topic = topic;

        // ---------------------------------------------------------------- Subscriptions
        // addSubscription(SqsSubscription) creates the queue policy (sns.amazonaws.com sqs:SendMessage with
        // aws:SourceArn = topic) and adds kms:Decrypt/GenerateDataKey for sns.amazonaws.com to the queue key policy.
        // The subscription DLQ gets its own queue policy from the Subscription construct.
        // 1) Orders: message attribute scope, prefix match on eventType (order.created, order.cancelled, ...)
        topic.addSubscription(
            new subscriptions.SqsSubscription(orders.queue, {
                rawMessageDelivery: true,
                deadLetterQueue: subscriptionDlq,
                filterPolicy: {
                    eventType: sns.SubscriptionFilter.stringFilter({ matchPrefixes: [p.filters.orderEventTypePrefix] }),
                },
            }),
        );
        // 2) High value: message body scope, numeric range on amount and exact match on currency
        topic.addSubscription(
            new subscriptions.SqsSubscription(highValue.queue, {
                rawMessageDelivery: true,
                deadLetterQueue: subscriptionDlq,
                filterPolicyWithMessageBody: {
                    amount: sns.FilterOrPolicy.filter(
                        sns.SubscriptionFilter.numericFilter({ greaterThanOrEqualTo: p.filters.highValueMinAmount }),
                    ),
                    currency: sns.FilterOrPolicy.filter(
                        sns.SubscriptionFilter.stringFilter({ allowlist: p.filters.highValueCurrencies }),
                    ),
                },
            }),
        );
        // 3) Audit: no filter policy, receives every message
        topic.addSubscription(
            new subscriptions.SqsSubscription(audit.queue, {
                rawMessageDelivery: true,
                deadLetterQueue: subscriptionDlq,
            }),
        );

        // ---------------------------------------------------------------- Consumer (optional)
        if (p.consumer.enabled) {
            const logGroup = new logs.LogGroup(this, 'ConsumerLogGroup', {
                logGroupName: `/aws/lambda/${prefix}-orders-consumer`,
                retention: p.consumer.logRetentionDays as logs.RetentionDays,
                removalPolicy: cdk.RemovalPolicy.DESTROY,
            });
            const role = new iam.Role(this, 'ConsumerRole', {
                assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
                description: 'Orders queue consumer',
            });
            logGroup.grants.write(role);
            const fn = new lambda.Function(this, 'OrdersConsumer', {
                functionName: `${prefix}-orders-consumer`,
                runtime: lambda.Runtime.PYTHON_3_15,
                handler: 'index.handler',
                code: lambda.Code.fromInline(CONSUMER_CODE),
                timeout: cdk.Duration.seconds(p.consumer.timeoutSeconds),
                memorySize: 256,
                role,
                logGroup,
            });
            fn.addEventSource(
                new eventSources.SqsEventSource(orders.queue, {
                    batchSize: p.consumer.batchSize,
                    reportBatchItemFailures: true,
                }),
            );
            this.consumer = fn;
        }

        // ---------------------------------------------------------------- Alarms
        const alarmTopic = new sns.Topic(this, 'AlarmTopic', {
            topicName: `${prefix}-fanout-alarms`,
            displayName: 'Fan-out alarms',
            masterKey: topicKey,
            enforceSSL: true,
        });
        this.alarmTopic = alarmTopic;
        // CloudWatch alarm actions publish as cloudwatch.amazonaws.com: CDK adds no statement for it.
        alarmTopic.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarms',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['sns:Publish'],
                resources: [alarmTopic.topicArn],
                conditions: { StringEquals: { 'aws:SourceAccount': cdk.Aws.ACCOUNT_ID } },
            }),
        );
        topicKey.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsToUseTheKey',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                resources: ['*'],
                conditions: { StringEquals: { 'aws:SourceAccount': cdk.Aws.ACCOUNT_ID } },
            }),
        );
        if (props.params.fanout.alarms.notificationEmail) {
            alarmTopic.addSubscription(new subscriptions.EmailSubscription(props.params.fanout.alarms.notificationEmail));
        }
        const action = new cwActions.SnsAction(alarmTopic);
        const addAlarm = (alarmId: string, metric: cloudwatch.IMetric, description: string): void => {
            const alarm = new cloudwatch.Alarm(this, alarmId, {
                alarmName: `${prefix}-fanout-${alarmId}`,
                alarmDescription: description,
                metric,
                threshold: 1,
                evaluationPeriods: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            });
            alarm.addAlarmAction(action);
        };
        const fiveMinutes = cdk.Duration.minutes(5);
        addAlarm(
            'NotificationsFailed',
            topic.metricNumberOfNotificationsFailed({ period: fiveMinutes, statistic: cloudwatch.Stats.SUM }),
            'SNS could not deliver to a subscriber queue (check the subscription DLQ, queue policy and key policy)',
        );
        addAlarm(
            'FilteredOutInvalidAttributes',
            topic.metricNumberOfNotificationsFilteredOutInvalidAttributes({ period: fiveMinutes, statistic: cloudwatch.Stats.SUM }),
            'Publishers sent message attributes that the filter policies cannot evaluate (for example a string where a number is expected)',
        );
        const dlqs: [string, sqs.IQueue][] = [
            ['SubscriptionDlqDepth', subscriptionDlq],
            ['OrdersDlqDepth', orders.dlq],
            ['HighValueDlqDepth', highValue.dlq],
            ['AuditDlqDepth', audit.dlq],
        ];
        for (const [alarmId, dlq] of dlqs) {
            addAlarm(
                alarmId,
                dlq.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(1), statistic: cloudwatch.Stats.MAXIMUM }),
                `Messages are waiting in ${dlq.node.id}`,
            );
        }

        // ---------------------------------------------------------------- Publisher policy
        // Managed policy to attach to producers: publish to the encrypted topic.
        new iam.ManagedPolicy(this, 'PublisherPolicy', {
            managedPolicyName: `${prefix}-fanout-publisher`,
            description: 'Publish to the fan-out topic (attach to producers)',
            statements: [
                new iam.PolicyStatement({ actions: ['sns:Publish'], resources: [topic.topicArn] }),
                new iam.PolicyStatement({
                    actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                    resources: [topicKey.keyArn],
                    conditions: { StringEquals: { 'kms:ViaService': `sns.${cdk.Aws.REGION}.amazonaws.com` } },
                }),
            ],
        });

        new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
        for (const [name, q] of Object.entries(this.queues)) {
            new cdk.CfnOutput(this, `${name.replace('-', '')}QueueUrl`, { value: q.queueUrl });
        }
        new cdk.CfnOutput(this, 'SubscriptionDlqUrl', { value: subscriptionDlq.queueUrl });
    }
}
