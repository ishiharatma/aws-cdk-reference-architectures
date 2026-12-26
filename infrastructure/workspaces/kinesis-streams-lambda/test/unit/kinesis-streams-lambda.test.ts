import * as fs from 'fs';
import * as path from 'path';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, provisionedParams, testParams } from 'test/helpers';
import { validateParams } from 'lib/stacks/kinesis-streams-lambda-stack';

/** Logical ID of the only resource of a type whose properties match. */
function logicalId(template: Template, type: string, props: object): string {
    const ids = Object.keys(template.findResources(type, { Properties: props }));
    expect(ids).toHaveLength(1);
    return ids[0];
}

describe('KinesisStreamsLambdaStack (on-demand, aws/kinesis)', () => {
    const template = Template.fromStack(buildStack());
    const failureQueueId = logicalId(template, 'AWS::SQS::Queue', { QueueName: 'example-test-events-consumer-failures' });
    const streamId = logicalId(template, 'AWS::Kinesis::Stream', { Name: 'example-test-events' });

    test('stream is on-demand with no shard count and uses the AWS managed key', () => {
        template.hasResourceProperties('AWS::Kinesis::Stream', {
            Name: 'example-test-events',
            StreamModeDetails: { StreamMode: 'ON_DEMAND' },
            RetentionPeriodHours: 24,
            StreamEncryption: { EncryptionType: 'KMS', KeyId: 'alias/aws/kinesis' },
            ShardCount: Match.absent(),
        });
        // Only the alarm topic key: no customer managed key for the stream.
        template.resourceCountIs('AWS::KMS::Key', 1);
    });

    test('event source mapping bounds a poison batch: bisect, record age, retries, on-failure queue', () => {
        template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
            EventSourceArn: { 'Fn::GetAtt': [streamId, 'Arn'] },
            StartingPosition: 'TRIM_HORIZON',
            BatchSize: 100,
            MaximumBatchingWindowInSeconds: 5,
            ParallelizationFactor: 2,
            BisectBatchOnFunctionError: true,
            MaximumRecordAgeInSeconds: 3600,
            MaximumRetryAttempts: 3,
            FunctionResponseTypes: ['ReportBatchItemFailures'],
            DestinationConfig: { OnFailure: { Destination: { 'Fn::GetAtt': [failureQueueId, 'Arn'] } } },
            TumblingWindowInSeconds: Match.absent(),
        });
        template.hasResourceProperties('AWS::Lambda::Function', { Runtime: 'python3.15', Timeout: 60 });
    });

    test('consumer role reads the stream and sends to the failure queue only', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Action: Match.arrayWith(['sqs:SendMessage']),
                        Resource: { 'Fn::GetAtt': [failureQueueId, 'Arn'] },
                    }),
                    Match.objectLike({
                        Action: Match.arrayWith(['kinesis:GetRecords', 'kinesis:GetShardIterator', 'kinesis:ListShards']),
                        Resource: { 'Fn::GetAtt': [streamId, 'Arn'] },
                    }),
                ]),
            },
        });
        const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
        expect(policies).not.toContain('kms:Decrypt');
    });

    test('failure queue is encrypted, TLS-only and keeps messages 14 days', () => {
        template.hasResourceProperties('AWS::SQS::Queue', {
            QueueName: 'example-test-events-consumer-failures',
            SqsManagedSseEnabled: true,
            MessageRetentionPeriod: 14 * 86400,
        });
        template.hasResourceProperties('AWS::SQS::QueuePolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
                ]),
            },
        });
    });

    test('alarms on Lambda IteratorAge, stream GetRecords iterator age and the failure queue', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            Namespace: 'AWS/Lambda',
            MetricName: 'IteratorAge',
            Statistic: 'Maximum',
            Threshold: 60000,
            EvaluationPeriods: 5,
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            Namespace: 'AWS/Kinesis',
            MetricName: 'GetRecords.IteratorAgeMilliseconds',
            Dimensions: [{ Name: 'StreamName', Value: { Ref: streamId } }],
            Statistic: 'Maximum',
            Threshold: 60000,
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            Namespace: 'AWS/SQS',
            MetricName: 'ApproximateNumberOfMessagesVisible',
            Threshold: 0,
            ComparisonOperator: 'GreaterThanThreshold',
        });
        const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'));
        expect(alarms).toHaveLength(3);
        alarms.forEach((alarm) => {
            expect(alarm.Properties.AlarmActions).toHaveLength(1);
            expect(alarm.Properties.OKActions).toHaveLength(1);
        });
    });

    test('alarm topic allows CloudWatch to publish', () => {
        template.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: 'AllowCloudWatchAlarmsPublish', Principal: { Service: 'cloudwatch.amazonaws.com' } }),
                ]),
            },
        });
        template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
    });

    test('inline handler reports the failed sequence number and returns tumbling window state', () => {
        const code = fs.readFileSync(path.join(__dirname, '../../lib/lambda/handler.py'), 'utf8');
        expect(code).toContain('"itemIdentifier": kinesis["sequenceNumber"]');
        expect(code).toContain('response["state"] = state');
    });
});

describe('KinesisStreamsLambdaStack (provisioned, customer managed key, tumbling window)', () => {
    const template = Template.fromStack(buildStack(provisionedParams()));

    test('stream is provisioned with the shard count and a customer managed key', () => {
        const keyId = logicalId(template, 'AWS::KMS::Key', { Description: 'Encrypts the events data stream' });
        template.hasResourceProperties('AWS::Kinesis::Stream', {
            ShardCount: 2,
            StreamModeDetails: { StreamMode: 'PROVISIONED' },
            StreamEncryption: { EncryptionType: 'KMS', KeyId: { 'Fn::GetAtt': [keyId, 'Arn'] } },
        });
        template.hasResourceProperties('AWS::KMS::Key', { Description: 'Encrypts the events data stream', EnableKeyRotation: true });
    });

    test('consumer can decrypt with the stream key', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([Match.objectLike({ Action: 'kms:Decrypt' })]),
            },
        });
    });

    test('tumbling window is set on the mapping', () => {
        template.hasResourceProperties('AWS::Lambda::EventSourceMapping', { TumblingWindowInSeconds: 60 });
    });
});

describe('validateParams', () => {
    const base = testParams().kinesis;

    test('accepts the test parameters', () => {
        expect(() => validateParams(base.stream, base.consumer)).not.toThrow();
    });

    test('rejects retention outside 24-8760 hours', () => {
        expect(() => validateParams({ ...base.stream, retentionHours: 12 }, base.consumer)).toThrow(/retentionHours/);
    });

    test('rejects a record age longer than the stream retention', () => {
        expect(() => validateParams(base.stream, { ...base.consumer, maxRecordAgeSeconds: 2 * 86400 })).toThrow(/maxRecordAgeSeconds/);
    });

    test('rejects a tumbling window above 15 minutes', () => {
        expect(() => validateParams(base.stream, { ...base.consumer, tumblingWindowSeconds: 901 })).toThrow(/tumblingWindowSeconds/);
    });
});
