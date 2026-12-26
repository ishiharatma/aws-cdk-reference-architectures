import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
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
import { ConsumerParams, StreamParams } from 'lib/types';

/** Props for {@link KinesisStreamsLambdaStack}. */
export interface KinesisStreamsLambdaStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/** Throws on parameter values the services would reject at deploy time. */
export function validateParams(s: StreamParams, c: ConsumerParams): void {
    const errors: string[] = [];
    if (s.retentionHours < 24 || s.retentionHours > 8760) {
        errors.push('retentionHours must be between 24 and 8760');
    }
    if (s.capacityMode === 'PROVISIONED' && s.shardCount < 1) {
        errors.push('shardCount must be at least 1 with PROVISIONED');
    }
    if (c.maxRecordAgeSeconds > s.retentionHours * 3600) {
        errors.push('maxRecordAgeSeconds longer than the stream retention has no effect: records expire first');
    }
    if (c.tumblingWindowSeconds !== undefined && (c.tumblingWindowSeconds < 1 || c.tumblingWindowSeconds > 900)) {
        errors.push('tumblingWindowSeconds must be between 1 and 900');
    }
    if (errors.length > 0) {
        throw new Error(`Invalid kinesis parameters: ${errors.join('; ')}`);
    }
}

/**
 * Kinesis data stream (SSE with aws/kinesis or a CMK) consumed by a Lambda function through an event source mapping that
 * bounds how long a poison record can block a shard, with an SQS on-failure destination and alarms.
 */
export class KinesisStreamsLambdaStack extends cdk.Stack {
    /** Stream the producers write to */
    public readonly stream: kinesis.IStream;
    /** Receives metadata of batches that exhausted retries or exceeded the record age */
    public readonly failureQueue: sqs.IQueue;
    /** Consumer function */
    public readonly consumer: lambda.IFunction;

    /** Creates the stream, the consumer, the failure queue and the alarms. */
    constructor(scope: Construct, id: string, props: KinesisStreamsLambdaStackProps) {
        super(scope, id, props);
        const { stream: s, consumer: c, alarms: a } = props.params.kinesis;
        validateParams(s, c);
        const prefix = `${props.project}-${props.environment}`;
        const streamName = `${prefix}-events`;

        // ---------------------------------------------------------------- Stream
        const streamKey =
            s.encryption === 'KMS'
                ? new kms.Key(this, 'StreamKey', {
                      alias: `alias/${prefix}-events-stream`,
                      description: 'Encrypts the events data stream',
                      enableKeyRotation: true,
                      removalPolicy: cdk.RemovalPolicy.DESTROY,
                  })
                : undefined;
        this.stream = new kinesis.Stream(this, 'Stream', {
            streamName,
            ...(s.capacityMode === 'ON_DEMAND'
                ? { streamMode: kinesis.StreamMode.ON_DEMAND }
                : { streamMode: kinesis.StreamMode.PROVISIONED, shardCount: s.shardCount }),
            ...(streamKey
                ? { encryption: kinesis.StreamEncryption.KMS, encryptionKey: streamKey }
                : { encryption: kinesis.StreamEncryption.MANAGED }),
            retentionPeriod: cdk.Duration.hours(s.retentionHours),
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        // ---------------------------------------------------------------- Failure queue
        // Gets a JSON document with the shard ID and the sequence number range of the discarded batch,
        // not the records: read them back with GetShardIterator/GetRecords while the stream still retains them.
        this.failureQueue = new sqs.Queue(this, 'FailureQueue', {
            queueName: `${prefix}-events-consumer-failures`,
            encryption: sqs.QueueEncryption.SQS_MANAGED,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(14),
        });

        // ---------------------------------------------------------------- Consumer
        const logGroup = new logs.LogGroup(this, 'ConsumerLogGroup', {
            logGroupName: `/aws/lambda/${prefix}-events-consumer`,
            retention: c.logRetentionDays as logs.RetentionDays,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const role = new iam.Role(this, 'ConsumerRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Consumer of the events data stream',
        });
        // Written out instead of AWSLambdaBasicExecutionRole so the role can write to its own log group only.
        logGroup.grants.write(role);

        this.consumer = new lambda.Function(this, 'Consumer', {
            functionName: `${prefix}-events-consumer`,
            runtime: lambda.Runtime.PYTHON_3_15,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromInline(fs.readFileSync(path.join(__dirname, '../lambda/handler.py'), 'utf8')),
            timeout: cdk.Duration.seconds(c.timeoutSeconds),
            memorySize: c.memorySize,
            role,
            logGroup,
            loggingFormat: lambda.LoggingFormat.JSON,
            description: 'Processes stream records and reports the first failed sequence number',
        });

        // The event source grants the role read on the stream (and kms:Decrypt on its key) and
        // sqs:SendMessage on the failure queue.
        this.consumer.addEventSource(
            new eventSources.KinesisEventSource(this.stream, {
                startingPosition: lambda.StartingPosition.TRIM_HORIZON,
                batchSize: c.batchSize,
                maxBatchingWindow: cdk.Duration.seconds(c.maxBatchingWindowSeconds),
                parallelizationFactor: c.parallelizationFactor,
                bisectBatchOnError: c.bisectBatchOnError,
                maxRecordAge: cdk.Duration.seconds(c.maxRecordAgeSeconds),
                retryAttempts: c.retryAttempts,
                reportBatchItemFailures: true,
                onFailure: new eventSources.SqsDlq(this.failureQueue),
                tumblingWindow: c.tumblingWindowSeconds !== undefined ? cdk.Duration.seconds(c.tumblingWindowSeconds) : undefined,
            }),
        );

        // ---------------------------------------------------------------- Alarms
        const topicKey = new kms.Key(this, 'AlarmTopicKey', {
            alias: `alias/${prefix}-events-alarm-topic`,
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
            topicName: `${prefix}-events-alarms`,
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

        // Lambda's IteratorAge: age of the last record in each batch when it reached the function.
        // It grows when the consumer is slow, throttled, or stuck retrying a poison batch.
        const lambdaIteratorAge = this.consumer
            .metric('IteratorAge', { period: cdk.Duration.minutes(1), statistic: cloudwatch.Stats.MAXIMUM })
            .createAlarm(this, 'ConsumerIteratorAgeAlarm', {
                alarmName: `${prefix}-events-consumer-iterator-age`,
                alarmDescription:
                    `${prefix}-events-consumer is more than ${a.iteratorAgeMilliseconds} ms behind ${streamName}. ` +
                    'Check the function errors and duration, a poison record retrying, or raise parallelizationFactor.',
                threshold: a.iteratorAgeMilliseconds,
                evaluationPeriods: a.iteratorAgeEvaluationPeriods,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            });
        // The stream-side view (all GetRecords consumers): also catches a mapping that is disabled or not polling,
        // when the function emits no IteratorAge at all.
        const streamIteratorAge = this.stream
            .metricGetRecordsIteratorAgeMilliseconds({ period: cdk.Duration.minutes(1), statistic: cloudwatch.Stats.MAXIMUM })
            .createAlarm(this, 'StreamIteratorAgeAlarm', {
                alarmName: `${prefix}-events-stream-iterator-age`,
                alarmDescription:
                    `GetRecords.IteratorAgeMilliseconds of ${streamName} is above ${a.iteratorAgeMilliseconds} ms. ` +
                    `Records older than the ${s.retentionHours} h retention are lost.`,
                threshold: a.iteratorAgeMilliseconds,
                evaluationPeriods: a.iteratorAgeEvaluationPeriods,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            });
        // A batch was given up on: the records were skipped and must be replayed by hand.
        const failureAlarm = this.failureQueue
            .metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(1), statistic: cloudwatch.Stats.MAXIMUM })
            .createAlarm(this, 'FailureQueueAlarm', {
                alarmName: `${prefix}-events-consumer-failures-not-empty`,
                alarmDescription:
                    'The consumer skipped a batch (retryAttempts or maxRecordAge reached). ' +
                    'Read the message for the shard and sequence numbers and replay the records before they expire.',
                threshold: 0,
                evaluationPeriods: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            });
        for (const alarm of [lambdaIteratorAge, streamIteratorAge, failureAlarm]) {
            alarm.addAlarmAction(action);
            alarm.addOkAction(action);
        }

        // ---------------------------------------------------------------- Outputs
        new cdk.CfnOutput(this, 'StreamName', { value: this.stream.streamName });
        new cdk.CfnOutput(this, 'StreamArn', { value: this.stream.streamArn });
        new cdk.CfnOutput(this, 'FailureQueueUrl', { value: this.failureQueue.queueUrl });
        new cdk.CfnOutput(this, 'PutRecordCommand', {
            description: 'Writes one test record (AWS CLI v2)',
            value: `aws kinesis put-record --stream-name ${streamName} --partition-key order-1 --cli-binary-format raw-in-base64-out --data '{"id":"order-1"}'`,
        });
    }
}
