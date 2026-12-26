import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, fifoParams, testParams } from 'test/helpers';

describe('SnsSqsFanoutFilterStack (standard topic)', () => {
    const template = Template.fromStack(buildStack());

    test('the topic is encrypted with the customer managed key', () => {
        template.hasResourceProperties('AWS::SNS::Topic', {
            TopicName: 'example-test-fanout',
            KmsMasterKeyId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^TopicKey'), 'Arn'] },
        });
    });

    test('seven queues (3 subscribers, 3 queue DLQs, 1 subscription DLQ), all with the CMK', () => {
        template.resourceCountIs('AWS::SQS::Queue', 7);
        const queues = template.findResources('AWS::SQS::Queue');
        for (const q of Object.values(queues)) {
            expect(q.Properties.KmsMasterKeyId).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^QueueKey/), 'Arn'] });
        }
    });

    test('three raw-delivery subscriptions, each with the subscription DLQ as redrive policy', () => {
        template.resourceCountIs('AWS::SNS::Subscription', 4); // 3 queues + e-mail
        const subs = Object.values(template.findResources('AWS::SNS::Subscription', { Properties: { Protocol: 'sqs' } }));
        expect(subs).toHaveLength(3);
        for (const s of subs) {
            expect(s.Properties.RawMessageDelivery).toBe(true);
            expect(s.Properties.RedrivePolicy).toEqual({
                deadLetterTargetArn: { 'Fn::GetAtt': [expect.stringMatching(/^SubscriptionDlq/), 'Arn'] },
            });
        }
    });

    test('orders subscription: message attribute scope with prefix match', () => {
        template.hasResourceProperties('AWS::SNS::Subscription', {
            Endpoint: { 'Fn::GetAtt': [Match.stringLikeRegexp('^OrdersQueue'), 'Arn'] },
            FilterPolicy: { eventType: [{ prefix: 'order.' }] },
            FilterPolicyScope: Match.absent(),
        });
    });

    test('high-value subscription: message body scope with numeric and exact match', () => {
        template.hasResourceProperties('AWS::SNS::Subscription', {
            Endpoint: { 'Fn::GetAtt': [Match.stringLikeRegexp('^HighValueQueue'), 'Arn'] },
            FilterPolicyScope: 'MessageBody',
            FilterPolicy: { amount: [{ numeric: ['>=', 100000] }], currency: ['JPY', 'USD'] },
        });
    });

    test('audit subscription has no filter policy', () => {
        template.hasResourceProperties('AWS::SNS::Subscription', {
            Endpoint: { 'Fn::GetAtt': [Match.stringLikeRegexp('^AuditQueue'), 'Arn'] },
            FilterPolicy: Match.absent(),
        });
    });

    test('each subscriber queue redrives to its own DLQ', () => {
        for (const name of ['Orders', 'HighValue', 'Audit']) {
            template.hasResourceProperties('AWS::SQS::Queue', {
                QueueName: Match.stringLikeRegexp('^example-test-(orders|high-value|audit)$'),
                RedrivePolicy: {
                    deadLetterTargetArn: { 'Fn::GetAtt': [Match.stringLikeRegexp(`^${name}Dlq`), 'Arn'] },
                    maxReceiveCount: 3,
                },
            });
        }
    });

    test('queue policies let only the topic send (subscriber queues and the subscription DLQ)', () => {
        for (const name of ['OrdersQueue', 'HighValueQueue', 'AuditQueue', 'SubscriptionDlq']) {
            template.hasResourceProperties('AWS::SQS::QueuePolicy', {
                Queues: [{ Ref: Match.stringLikeRegexp(`^${name}`) }],
                PolicyDocument: {
                    Statement: Match.arrayWith([
                        Match.objectLike({
                            Action: 'sqs:SendMessage',
                            Principal: { Service: 'sns.amazonaws.com' },
                            Condition: { ArnEquals: { 'aws:SourceArn': { Ref: Match.stringLikeRegexp('^FanoutTopic') } } },
                        }),
                    ]),
                },
            });
        }
    });

    test('queue key policy lets SNS use the key only for this topic', () => {
        template.hasResourceProperties('AWS::KMS::Key', {
            Description: 'Encrypts the subscriber queues and their dead-letter queues',
            EnableKeyRotation: true,
            KeyPolicy: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Action: ['kms:Decrypt', 'kms:GenerateDataKey'],
                        Principal: { Service: 'sns.amazonaws.com' },
                        Condition: { ArnEquals: { 'aws:SourceArn': { Ref: Match.stringLikeRegexp('^FanoutTopic') } } },
                    }),
                ]),
            },
        });
    });

    test('topic key policy lets CloudWatch alarms publish to the encrypted alarm topic', () => {
        template.hasResourceProperties('AWS::KMS::Key', {
            Description: 'Encrypts the fan-out topic and the alarm topic',
            KeyPolicy: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Sid: 'AllowCloudWatchAlarmsToUseTheKey',
                        Principal: { Service: 'cloudwatch.amazonaws.com' },
                    }),
                ]),
            },
        });
    });

    test('alarm topic accepts CloudWatch alarms', () => {
        template.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: 'AllowCloudWatchAlarms', Principal: { Service: 'cloudwatch.amazonaws.com' } }),
                ]),
            },
        });
    });

    test('alarms on failed notifications, invalid attributes and the four DLQs', () => {
        template.resourceCountIs('AWS::CloudWatch::Alarm', 6);
        template.hasResourceProperties('AWS::CloudWatch::Alarm', { Namespace: 'AWS/SNS', MetricName: 'NumberOfNotificationsFailed' });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            Namespace: 'AWS/SNS',
            MetricName: 'NumberOfNotificationsFilteredOut-InvalidAttributes',
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            Namespace: 'AWS/SQS',
            MetricName: 'ApproximateNumberOfMessagesVisible',
            Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [Match.stringLikeRegexp('^SubscriptionDlq'), 'QueueName'] } }],
        });
    });

    test('consumer: python3.15 with partial batch responses on the orders queue', () => {
        template.hasResourceProperties('AWS::Lambda::Function', { Runtime: 'python3.15', Timeout: 30 });
        template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
            EventSourceArn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^OrdersQueue'), 'Arn'] },
            FunctionResponseTypes: ['ReportBatchItemFailures'],
            BatchSize: 10,
        });
    });

    test('consumer is optional', () => {
        const t = Template.fromStack(buildStack(testParams((p) => ({ ...p, consumer: { ...p.consumer, enabled: false } }))));
        t.resourceCountIs('AWS::Lambda::Function', 0);
        t.resourceCountIs('AWS::Lambda::EventSourceMapping', 0);
    });
});

describe('SnsSqsFanoutFilterStack (FIFO topic)', () => {
    const template = Template.fromStack(buildStack(fifoParams()));

    test('FIFO topic with content-based deduplication', () => {
        template.hasResourceProperties('AWS::SNS::Topic', {
            TopicName: 'example-test-fanout.fifo',
            FifoTopic: true,
            ContentBasedDeduplication: true,
        });
    });

    test('every queue, DLQs included, is FIFO', () => {
        const queues = Object.values(template.findResources('AWS::SQS::Queue'));
        expect(queues).toHaveLength(7);
        for (const q of queues) {
            expect(q.Properties.FifoQueue).toBe(true);
            expect(q.Properties.QueueName).toMatch(/\.fifo$/);
        }
    });

    test('filter policies are kept on the FIFO subscriptions', () => {
        template.hasResourceProperties('AWS::SNS::Subscription', { FilterPolicyScope: 'MessageBody' });
        template.hasResourceProperties('AWS::SNS::Subscription', { FilterPolicy: { eventType: [{ prefix: 'order.' }] } });
    });
});

describe('parameter validation', () => {
    test('visibility timeout shorter than 6 x function timeout is rejected', () => {
        expect(() => buildStack(testParams((p) => ({ ...p, queues: { ...p.queues, visibilityTimeoutSeconds: 60 } })))).toThrow(
            /visibilityTimeoutSeconds/,
        );
    });

    test('DLQ retention not longer than the source retention is rejected', () => {
        expect(() => buildStack(testParams((p) => ({ ...p, queues: { ...p.queues, dlqRetentionDays: 4 } })))).toThrow(
            /dlqRetentionDays/,
        );
    });
});
