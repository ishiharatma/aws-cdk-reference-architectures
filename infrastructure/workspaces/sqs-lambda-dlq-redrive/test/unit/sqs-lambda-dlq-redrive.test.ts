import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, kmsParams, testParams } from 'test/helpers';
import { visibilityTimeoutSeconds } from 'lib/constructs/queue-settings';

/** Logical ID of the only resource of a type whose properties match. */
function logicalId(template: Template, type: string, props: object): string {
    const ids = Object.keys(template.findResources(type, { Properties: props }));
    expect(ids).toHaveLength(1);
    return ids[0];
}

describe('SqsLambdaDlqRedriveStack (SSE-SQS)', () => {
    const template = Template.fromStack(buildStack());
    const dlqId = logicalId(template, 'AWS::SQS::Queue', { QueueName: 'example-test-orders-dlq' });

    test('visibility timeout is 6 x function timeout + batching window', () => {
        expect(visibilityTimeoutSeconds(testParams().dlqRedrive.consumer)).toBe(185);
        template.hasResourceProperties('AWS::SQS::Queue', {
            QueueName: 'example-test-orders',
            VisibilityTimeout: 185,
            MessageRetentionPeriod: 4 * 86400,
            SqsManagedSseEnabled: true,
        });
        template.hasResourceProperties('AWS::Lambda::Function', { Timeout: 30, Runtime: 'python3.15' });
    });

    test('source queue redrives to the DLQ after maxReceiveCount receives', () => {
        template.hasResourceProperties('AWS::SQS::Queue', {
            QueueName: 'example-test-orders',
            RedrivePolicy: { deadLetterTargetArn: { 'Fn::GetAtt': [dlqId, 'Arn'] }, maxReceiveCount: 3 },
        });
    });

    test('DLQ keeps messages longer than the source and accepts only the source queue', () => {
        template.hasResourceProperties('AWS::SQS::Queue', {
            QueueName: 'example-test-orders-dlq',
            MessageRetentionPeriod: 14 * 86400,
            SqsManagedSseEnabled: true,
            RedriveAllowPolicy: {
                redrivePermission: 'byQueue',
                sourceQueueArns: [
                    { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':sqs:ap-northeast-1:123456789012:example-test-orders']] },
                ],
            },
        });
    });

    test('event source mapping reports batch item failures and caps concurrency', () => {
        template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
            BatchSize: 10,
            MaximumBatchingWindowInSeconds: 5,
            FunctionResponseTypes: ['ReportBatchItemFailures'],
            ScalingConfig: { MaximumConcurrency: 5 },
        });
    });

    test('both queues deny non-TLS access', () => {
        template.resourcePropertiesCountIs(
            'AWS::SQS::QueuePolicy',
            {
                PolicyDocument: {
                    Statement: Match.arrayWith([
                        Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
                    ]),
                },
            },
            2,
        );
    });

    test('alarms on the oldest message age and on any DLQ message, with ALARM and OK actions', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            MetricName: 'ApproximateAgeOfOldestMessage',
            Namespace: 'AWS/SQS',
            Statistic: 'Maximum',
            Period: 60,
            Threshold: 300,
            EvaluationPeriods: 3,
            ComparisonOperator: 'GreaterThanThreshold',
            TreatMissingData: 'notBreaching',
            AlarmActions: Match.anyValue(),
            OKActions: Match.anyValue(),
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            MetricName: 'ApproximateNumberOfMessagesVisible',
            Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [dlqId, 'QueueName'] } }],
            Threshold: 0,
            EvaluationPeriods: 1,
            ComparisonOperator: 'GreaterThanThreshold',
        });
    });

    test('redrive operator policy can move messages from the DLQ to the source only', () => {
        template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
            ManagedPolicyName: 'example-test-orders-dlq-redrive',
            PolicyDocument: {
                Statement: [
                    Match.objectLike({
                        Action: Match.arrayWith(['sqs:StartMessageMoveTask', 'sqs:ReceiveMessage', 'sqs:DeleteMessage']),
                        Resource: { 'Fn::GetAtt': [dlqId, 'Arn'] },
                    }),
                    Match.objectLike({ Action: ['sqs:SendMessage', 'sqs:GetQueueAttributes'] }),
                ],
            },
        });
    });

    test('no KMS key for the queues with SSE-SQS (only the alarm topic key)', () => {
        template.resourceCountIs('AWS::KMS::Key', 1);
    });

    test('inline handler returns batchItemFailures', () => {
        template.hasResourceProperties('AWS::Lambda::Function', {
            Code: { ZipFile: Match.stringLikeRegexp('batchItemFailures') },
            Handler: 'index.handler',
        });
    });
});

describe('SqsLambdaDlqRedriveStack (SSE-KMS)', () => {
    const template = Template.fromStack(buildStack(kmsParams()));
    const keyId = logicalId(template, 'AWS::KMS::Key', { Description: 'Encrypts the orders queue and its dead-letter queue' });

    test('both queues use the same customer managed key', () => {
        for (const name of ['example-test-orders', 'example-test-orders-dlq']) {
            template.hasResourceProperties('AWS::SQS::Queue', {
                QueueName: name,
                KmsMasterKeyId: { 'Fn::GetAtt': [keyId, 'Arn'] },
                KmsDataKeyReusePeriodSeconds: 300,
            });
        }
    });

    test('consumer and redrive operator can decrypt with the queue key', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Action: 'kms:Decrypt', Resource: { 'Fn::GetAtt': [keyId, 'Arn'] } }),
                ]),
            },
        });
        template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Action: ['kms:Decrypt', 'kms:GenerateDataKey'], Resource: { 'Fn::GetAtt': [keyId, 'Arn'] } }),
                ]),
            },
        });
    });
});

describe('parameter validation', () => {
    test.each([
        ['DLQ retention not longer than source', { queue: { dlqRetentionDays: 4 } }, /dlqRetentionDays/],
        ['maxConcurrency below 2', { consumer: { maxConcurrency: 1 } }, /maxConcurrency/],
        ['batch above 10 without window', { consumer: { batchSize: 100, maxBatchingWindowSeconds: 0 } }, /batchSize/],
        ['max timeout and window stay below the 12 h limit', { consumer: { timeoutSeconds: 900, maxBatchingWindowSeconds: 300, batchSize: 10 } }, /OK/],
    ])('%s', (_name, change, message) => {
        const envParams = testParams((p) => ({
            ...p,
            queue: { ...p.queue, ...(change as { queue?: object }).queue },
            consumer: { ...p.consumer, ...(change as { consumer?: object }).consumer },
        }));
        if (message.source === 'OK') {
            // 6 x 900 + 300 = 5700 s is still below 12 hours: no error
            expect(() => buildStack(envParams)).not.toThrow();
        } else {
            expect(() => buildStack(envParams)).toThrow(message);
        }
    });
});
