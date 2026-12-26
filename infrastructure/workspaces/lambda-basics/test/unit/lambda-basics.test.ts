import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

/** Resources of a template, as returned by `findResources`. */
type Resources = Record<string, { Properties: Record<string, unknown>; DeletionPolicy?: string }>;

describe('LambdaBasicsStack', () => {
    const template = Template.fromStack(buildStack());

    test('Python 3.13 on ARM64 with explicit memory, timeout, reserved concurrency and environment', () => {
        template.resourceCountIs('AWS::Lambda::Function', 1);
        template.hasResourceProperties('AWS::Lambda::Function', {
            FunctionName: 'example-test-hello',
            Runtime: 'python3.13',
            Architectures: ['arm64'],
            Handler: 'index.handler',
            MemorySize: 256,
            Timeout: 10,
            ReservedConcurrentExecutions: 5,
            Environment: { Variables: { GREETING: 'Hello from test' } },
            Code: { ZipFile: Match.stringLikeRegexp('def handler\\(event, context\\)') },
        });
    });

    test('reserved concurrency is left out when not set', () => {
        const t = Template.fromStack(
            buildStack(testParams((p) => ({ ...p, reservedConcurrentExecutions: undefined }))),
        );
        const fn = Object.values(t.findResources('AWS::Lambda::Function') as Resources)[0];
        expect(fn.Properties.ReservedConcurrentExecutions).toBeUndefined();
    });

    test('logs go to its own log group, in JSON, with retention and deletion handled by the stack', () => {
        template.hasResource('AWS::Logs::LogGroup', {
            Properties: { LogGroupName: '/aws/lambda/example-test-hello', RetentionInDays: 14 },
            DeletionPolicy: 'Delete',
        });
        template.hasResourceProperties('AWS::Lambda::Function', {
            LoggingConfig: {
                LogGroup: { Ref: Match.stringLikeRegexp('^LogGroup') },
                LogFormat: 'JSON',
                ApplicationLogLevel: 'INFO',
                SystemLogLevel: 'WARN',
            },
        });
    });

    test('an unsupported retention is rejected at synth time', () => {
        expect(() => buildStack(testParams((p) => ({ ...p, logRetentionDays: 10 })))).toThrow(/logRetentionDays 10/);
    });

    test('the execution role has no managed policy and may write only to its own log group and failure queue', () => {
        const roles = Object.values(template.findResources('AWS::IAM::Role') as Resources);
        expect(roles).toHaveLength(1);
        expect(roles[0].Properties.ManagedPolicyArns).toBeUndefined();
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: [
                    {
                        Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
                        Effect: 'Allow',
                        Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^LogGroup'), 'Arn'] },
                    },
                    {
                        Action: ['sqs:SendMessage', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl'],
                        Effect: 'Allow',
                        Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^FailureQueue'), 'Arn'] },
                    },
                ],
            },
        });
    });

    test('the live alias points to a published version', () => {
        template.resourceCountIs('AWS::Lambda::Version', 1);
        template.hasResourceProperties('AWS::Lambda::Alias', {
            Name: 'live',
            FunctionVersion: { 'Fn::GetAtt': [Match.stringLikeRegexp('^FunctionCurrentVersion'), 'Version'] },
        });
    });

    test('async retries, max event age and the on-failure queue are set on the alias, not on $LATEST', () => {
        template.resourceCountIs('AWS::Lambda::EventInvokeConfig', 1);
        template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
            MaximumEventAgeInSeconds: 3600,
            MaximumRetryAttempts: 2,
            Qualifier: { 'Fn::Select': [7, { 'Fn::Split': [':', { Ref: Match.stringLikeRegexp('^LiveAlias') }] }] },
            DestinationConfig: {
                OnFailure: { Destination: { 'Fn::GetAtt': [Match.stringLikeRegexp('^FailureQueue'), 'Arn'] } },
            },
        });
        template.hasResourceProperties('AWS::SQS::Queue', {
            QueueName: 'example-test-hello-async-failures',
            SqsManagedSseEnabled: true,
            MessageRetentionPeriod: 1209600,
        });
    });

    test('the Function URL is on the alias with IAM auth, and no public invoke permission exists', () => {
        template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'AWS_IAM', Qualifier: 'live' });
        template.resourceCountIs('AWS::Lambda::Permission', 0);
    });

    test('errors, throttles and async failures alarm to the topic on ALARM and OK', () => {
        const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm') as Resources);
        const byName = Object.fromEntries(alarms.map((a) => [a.Properties.AlarmName as string, a.Properties]));
        expect(Object.keys(byName).sort()).toEqual([
            'example-test-hello-async-failures',
            'example-test-hello-errors',
            'example-test-hello-throttles',
        ]);
        expect(byName['example-test-hello-errors']).toMatchObject({
            Namespace: 'AWS/Lambda',
            MetricName: 'Errors',
            Statistic: 'Sum',
            Period: 300,
            Threshold: 1,
            ComparisonOperator: 'GreaterThanOrEqualToThreshold',
            TreatMissingData: 'notBreaching',
        });
        expect(byName['example-test-hello-throttles']).toMatchObject({ MetricName: 'Throttles', Statistic: 'Sum' });
        expect(byName['example-test-hello-async-failures']).toMatchObject({
            Namespace: 'AWS/SQS',
            MetricName: 'ApproximateNumberOfMessagesVisible',
            Statistic: 'Maximum',
        });
        for (const alarm of Object.values(byName)) {
            expect(alarm.AlarmActions).toEqual([{ Ref: expect.stringMatching(/^AlarmTopic/) }]);
            expect(alarm.OKActions).toEqual([{ Ref: expect.stringMatching(/^AlarmTopic/) }]);
        }
    });

    test('CloudWatch alarms may publish to the SSL-only topic, and the e-mail subscription is created', () => {
        template.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Sid: 'AllowCloudWatchAlarmsPublish',
                        Principal: { Service: 'cloudwatch.amazonaws.com' },
                        Action: 'sns:Publish',
                    }),
                ]),
            },
        });
        template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
    });
});
