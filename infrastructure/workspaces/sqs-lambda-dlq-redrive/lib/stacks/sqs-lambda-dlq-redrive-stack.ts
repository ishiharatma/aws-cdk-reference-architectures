import * as fs from 'fs';
import * as path from 'path';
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
import { validateParams, visibilityTimeoutSeconds } from 'lib/constructs/queue-settings';

/** Props for {@link SqsLambdaDlqRedriveStack}. */
export interface SqsLambdaDlqRedriveStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/**
 * SQS standard queue consumed by Lambda with partial batch responses, a dead-letter queue, alarms and an
 * operator policy for moving messages from the DLQ back to the source queue.
 */
export class SqsLambdaDlqRedriveStack extends cdk.Stack {
    /** Queue the producers send to */
    public readonly sourceQueue: sqs.IQueue;
    /** Messages that failed `maxReceiveCount` times */
    public readonly deadLetterQueue: sqs.IQueue;
    /** Consumer function */
    public readonly consumer: lambda.IFunction;

    /** Creates the queues, the consumer, the alarms and the redrive operator policy. */
    constructor(scope: Construct, id: string, props: SqsLambdaDlqRedriveStackProps) {
        super(scope, id, props);
        const { queue: q, consumer: c, alarms: a } = props.params.dlqRedrive;
        validateParams(q, c);
        const prefix = `${props.project}-${props.environment}`;
        const sourceQueueName = `${prefix}-orders`;
        const dlqName = `${prefix}-orders-dlq`;

        // ---------------------------------------------------------------- Queues
        const queueKey =
            q.encryption === 'KMS'
                ? new kms.Key(this, 'QueueKey', {
                      alias: `alias/${prefix}-orders-queue`,
                      description: 'Encrypts the orders queue and its dead-letter queue',
                      enableKeyRotation: true,
                      removalPolicy: cdk.RemovalPolicy.DESTROY,
                  })
                : undefined;
        const encryption = queueKey
            ? { encryption: sqs.QueueEncryption.KMS, encryptionMasterKey: queueKey, dataKeyReuse: cdk.Duration.minutes(5) }
            : { encryption: sqs.QueueEncryption.SQS_MANAGED };

        // Only the source queue may use this queue as its DLQ. The source ARN is built from the fixed queue name:
        // referencing the source queue object here would make the two queues depend on each other.
        const sourceQueueArn = cdk.Stack.of(this).formatArn({
            service: 'sqs',
            resource: sourceQueueName,
            arnFormat: cdk.ArnFormat.NO_RESOURCE_NAME,
        });
        this.deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
            queueName: dlqName,
            ...encryption,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(q.dlqRetentionDays),
            redriveAllowPolicy: {
                redrivePermission: sqs.RedrivePermission.BY_QUEUE,
                sourceQueues: [sqs.Queue.fromQueueArn(this, 'SourceQueueRef', sourceQueueArn)],
            },
        });

        this.sourceQueue = new sqs.Queue(this, 'SourceQueue', {
            queueName: sourceQueueName,
            ...encryption,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(q.retentionDays),
            visibilityTimeout: cdk.Duration.seconds(visibilityTimeoutSeconds(c)),
            deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: q.maxReceiveCount },
        });

        // ---------------------------------------------------------------- Consumer
        const logGroup = new logs.LogGroup(this, 'ConsumerLogGroup', {
            logGroupName: `/aws/lambda/${prefix}-orders-consumer`,
            retention: c.logRetentionDays as logs.RetentionDays,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const role = new iam.Role(this, 'ConsumerRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Consumer of the orders queue',
        });
        // Written out instead of AWSLambdaBasicExecutionRole so the role can write to its own log group only.
        logGroup.grants.write(role);

        this.consumer = new lambda.Function(this, 'Consumer', {
            functionName: `${prefix}-orders-consumer`,
            runtime: lambda.Runtime.PYTHON_3_15,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromInline(fs.readFileSync(path.join(__dirname, '../lambda/handler.py'), 'utf8')),
            timeout: cdk.Duration.seconds(c.timeoutSeconds),
            memorySize: c.memorySize,
            role,
            logGroup,
            loggingFormat: lambda.LoggingFormat.JSON,
            description: 'Processes orders and reports partial batch failures',
        });

        // grantConsumeMessages (called by the event source) also grants kms:Decrypt on the queue key.
        this.consumer.addEventSource(
            new eventSources.SqsEventSource(this.sourceQueue, {
                batchSize: c.batchSize,
                maxBatchingWindow: cdk.Duration.seconds(c.maxBatchingWindowSeconds),
                reportBatchItemFailures: true,
                maxConcurrency: c.maxConcurrency,
            }),
        );

        // ---------------------------------------------------------------- Alarms
        const topicKey = new kms.Key(this, 'AlarmTopicKey', {
            alias: `alias/${prefix}-orders-alarm-topic`,
            description: 'Encrypts the alarm notification topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        // CloudWatch can publish to an encrypted topic only with a customer managed key that allows it.
        topicKey.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarms',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                resources: ['*'],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        const topic = new sns.Topic(this, 'AlarmTopic', {
            topicName: `${prefix}-orders-alarms`,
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
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        if (a.notificationEmail) {
            topic.addSubscription(new subscriptions.EmailSubscription(a.notificationEmail));
        }
        const action = new cwActions.SnsAction(topic);

        // The consumer is falling behind or stuck: messages wait longer than expected.
        const backlogAlarm = this.sourceQueue
            .metricApproximateAgeOfOldestMessage({ period: cdk.Duration.minutes(1), statistic: cloudwatch.Stats.MAXIMUM })
            .createAlarm(this, 'OldestMessageAgeAlarm', {
                alarmName: `${prefix}-orders-oldest-message-age`,
                alarmDescription:
                    `The oldest message in ${sourceQueueName} is older than ${a.oldestMessageAgeSeconds} s. ` +
                    'Check the consumer errors and throttles, and whether maxConcurrency is too low for the traffic.',
                threshold: a.oldestMessageAgeSeconds,
                evaluationPeriods: a.oldestMessageAgeEvaluationPeriods,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                // SQS stops sending metrics for a queue that has been inactive for a while: no data = no backlog.
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            });
        // Any message in the DLQ needs a person: fix the cause, then redrive.
        const dlqAlarm = this.deadLetterQueue
            .metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(1), statistic: cloudwatch.Stats.MAXIMUM })
            .createAlarm(this, 'DeadLetterQueueAlarm', {
                alarmName: `${prefix}-orders-dlq-not-empty`,
                alarmDescription:
                    `${dlqName} has messages that failed ${q.maxReceiveCount} times. ` +
                    'Read them, fix the cause, then move them back with aws sqs start-message-move-task.',
                threshold: 0,
                evaluationPeriods: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            });
        for (const alarm of [backlogAlarm, dlqAlarm]) {
            alarm.addAlarmAction(action);
            alarm.addOkAction(action);
        }

        // ---------------------------------------------------------------- Redrive operator policy
        // Attach to the operator role or group that runs `aws sqs start-message-move-task`.
        const redriveStatements = [
            new iam.PolicyStatement({
                sid: 'ReadAndMoveFromDlq',
                actions: [
                    'sqs:StartMessageMoveTask',
                    'sqs:ListMessageMoveTasks',
                    'sqs:CancelMessageMoveTask',
                    'sqs:ReceiveMessage',
                    'sqs:DeleteMessage',
                    'sqs:GetQueueAttributes',
                ],
                resources: [this.deadLetterQueue.queueArn],
            }),
            new iam.PolicyStatement({
                sid: 'SendBackToSource',
                actions: ['sqs:SendMessage', 'sqs:GetQueueAttributes'],
                resources: [this.sourceQueue.queueArn],
            }),
        ];
        if (queueKey) {
            redriveStatements.push(
                new iam.PolicyStatement({
                    sid: 'UseQueueKey',
                    actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
                    resources: [queueKey.keyArn],
                }),
            );
        }
        const redrivePolicy = new iam.ManagedPolicy(this, 'RedriveOperatorPolicy', {
            managedPolicyName: `${prefix}-orders-dlq-redrive`,
            description: 'Inspect the orders DLQ and move its messages back to the source queue',
            statements: redriveStatements,
        });

        // ---------------------------------------------------------------- Outputs
        new cdk.CfnOutput(this, 'SourceQueueUrl', { value: this.sourceQueue.queueUrl });
        new cdk.CfnOutput(this, 'DeadLetterQueueUrl', { value: this.deadLetterQueue.queueUrl });
        new cdk.CfnOutput(this, 'DeadLetterQueueArn', { value: this.deadLetterQueue.queueArn });
        new cdk.CfnOutput(this, 'RedriveOperatorPolicyArn', { value: redrivePolicy.managedPolicyArn });
        new cdk.CfnOutput(this, 'RedriveCommand', {
            description: 'Moves every DLQ message back to the queue it came from',
            value: `aws sqs start-message-move-task --source-arn ${this.deadLetterQueue.queueArn} --max-number-of-messages-per-second 10`,
        });
    }
}
