import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack } from 'test/helpers';

describe('Scheduler roles, dead-letter queues and alarms', () => {
    const template = Template.fromStack(buildStack());

    test('scheduler roles trust scheduler.amazonaws.com only for this account and schedule group', () => {
        const roles = template.findResources('AWS::IAM::Role', {
            Properties: {
                AssumeRolePolicyDocument: {
                    Statement: Match.arrayWith([Match.objectLike({ Principal: { Service: 'scheduler.amazonaws.com' } })]),
                },
            },
        });
        // One role per target ARN: the Lambda role is shared by the daily and heartbeat schedules
        expect(Object.keys(roles)).toHaveLength(3);
        for (const role of Object.values(roles)) {
            expect(role.Properties.AssumeRolePolicyDocument.Statement[0].Condition).toEqual({
                StringEquals: {
                    'aws:SourceAccount': '123456789012',
                    'aws:SourceArn': { 'Fn::GetAtt': [expect.stringMatching(/^ScheduleGroup/), 'Arn'] },
                },
            });
        }
    });

    test('no Lambda resource-based permission: Scheduler invokes the function with its role', () => {
        template.resourceCountIs('AWS::Lambda::Permission', 0);
    });

    test('the SNS target role can use the topic key (granted by SnsPublish)', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Action: 'sns:Publish' }),
                    Match.objectLike({ Action: ['kms:Decrypt', 'kms:GenerateDataKey*'] }),
                ]),
            },
        });
    });

    test('the universal target role may stop only tagged instances and write to the DLQ', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: [
                    {
                        Action: 'ec2:StopInstances',
                        Effect: 'Allow',
                        Condition: { StringEquals: { 'aws:ResourceTag/AutoStop': 'true' } },
                        Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':ec2:ap-northeast-1:123456789012:instance/*']] },
                    },
                    {
                        Action: 'sqs:SendMessage',
                        Effect: 'Allow',
                        Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ScheduleDeadLetterQueue'), 'Arn'] },
                    },
                ],
            },
        });
    });

    test('queues use SSE-SQS and keep messages for 14 days', () => {
        template.resourceCountIs('AWS::SQS::Queue', 2);
        template.allResourcesProperties('AWS::SQS::Queue', { SqsManagedSseEnabled: true, MessageRetentionPeriod: 1209600 });
    });

    test('function failures go to the failure queue after 2 Lambda retries', () => {
        template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
            MaximumRetryAttempts: 2,
            DestinationConfig: {
                OnFailure: { Destination: { 'Fn::GetAtt': [Match.stringLikeRegexp('^JobFailureQueue'), 'Arn'] } },
            },
        });
    });

    test('alarm on the DLQ depth notifies the topic on ALARM and OK', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-schedule-dlq-depth',
            MetricName: 'ApproximateNumberOfMessagesVisible',
            Namespace: 'AWS/SQS',
            Dimensions: [{ Name: 'QueueName', Value: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ScheduleDeadLetterQueue'), 'QueueName'] } }],
            Threshold: 1,
            ComparisonOperator: 'GreaterThanOrEqualToThreshold',
            TreatMissingData: 'notBreaching',
            AlarmActions: [{ Ref: Match.stringLikeRegexp('^NotificationTopic') }],
            OKActions: [{ Ref: Match.stringLikeRegexp('^NotificationTopic') }],
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'example-test-job-failure-depth' });
    });

    test('alarm when Scheduler cannot write to the DLQ (per schedule group)', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-schedule-dlq-delivery-failed',
            Namespace: 'AWS/Scheduler',
            MetricName: 'InvocationsFailedToBeSentToDeadLetterCount',
            Dimensions: [{ Name: 'ScheduleGroup', Value: 'example-test-schedules' }],
            Statistic: 'Sum',
        });
    });
});
