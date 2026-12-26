import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStage } from 'test/helpers';

describe('NotificationTopicConstruct', () => {
    const template = Template.fromStack(buildStage().homeStack);

    test('the topic is encrypted with a customer managed key that EventBridge and CloudWatch may use', () => {
        template.hasResourceProperties('AWS::SNS::Topic', {
            TopicName: 'example-test-ops-notification',
            KmsMasterKeyId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^NotificationTopicKey'), 'Arn'] },
        });
        template.hasResourceProperties('AWS::KMS::Key', {
            EnableKeyRotation: true,
            KeyPolicy: {
                Statement: Match.arrayWith(
                    ['events.amazonaws.com', 'cloudwatch.amazonaws.com'].map((service) =>
                        Match.objectLike({
                            Effect: 'Allow',
                            Principal: { Service: service },
                            Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                            Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } },
                        }),
                    ),
                ),
            },
        });
    });

    test('the enforceSSL topic policy still lets EventBridge and CloudWatch alarms publish', () => {
        template.resourceCountIs('AWS::SNS::TopicPolicy', 1);
        template.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
                    Match.objectLike({ Effect: 'Allow', Action: 'sns:Publish', Principal: { Service: 'cloudwatch.amazonaws.com' } }),
                    Match.objectLike({ Effect: 'Allow', Action: 'sns:Publish', Principal: { Service: 'events.amazonaws.com' } }),
                ]),
            },
        });
    });

    test('the e-mail address is subscribed', () => {
        template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
    });

    test('a message in the dead-letter queue raises an alarm on the topic', () => {
        template.hasResourceProperties('AWS::SQS::Queue', {
            QueueName: 'example-test-ops-notification-dlq',
            SqsManagedSseEnabled: true,
            MessageRetentionPeriod: 1209600,
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-ops-notification-dlq-not-empty',
            MetricName: 'ApproximateNumberOfMessagesVisible',
            Namespace: 'AWS/SQS',
            Statistic: 'Maximum',
            Threshold: 1,
            ComparisonOperator: 'GreaterThanOrEqualToThreshold',
            TreatMissingData: 'notBreaching',
            AlarmActions: [{ Ref: Match.stringLikeRegexp('^NotificationTopic') }],
        });
    });
});
