import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import { buildStack, testParams } from 'test/helpers';

const dlqArn = { 'Fn::GetAtt': [Match.stringLikeRegexp('^ScheduleDeadLetterQueue'), 'Arn'] };

describe('EventBridge Scheduler schedules', () => {
    const template = Template.fromStack(buildStack());

    test('all schedules live in the custom schedule group', () => {
        template.hasResourceProperties('AWS::Scheduler::ScheduleGroup', { Name: 'example-test-schedules' });
        const schedules = template.findResources('AWS::Scheduler::Schedule');
        expect(Object.keys(schedules)).toHaveLength(4);
        for (const s of Object.values(schedules)) {
            // A literal name, not a Ref: the order comes from the explicit DependsOn
            expect(s.Properties.GroupName).toBe('example-test-schedules');
            expect(s.DependsOn).toEqual(expect.arrayContaining([expect.stringMatching(/^ScheduleGroup/)]));
        }
    });

    test('daily report: cron in Asia/Tokyo, flexible window, short retry policy and DLQ', () => {
        template.hasResourceProperties('AWS::Scheduler::Schedule', {
            Name: 'example-test-daily-report',
            ScheduleExpression: 'cron(0 9 ? * MON-FRI *)',
            ScheduleExpressionTimezone: 'Asia/Tokyo',
            FlexibleTimeWindow: { Mode: 'FLEXIBLE', MaximumWindowInMinutes: 15 },
            State: 'ENABLED',
            Target: Match.objectLike({
                Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^JobFunction'), 'Arn'] },
                RetryPolicy: { MaximumRetryAttempts: 3, MaximumEventAgeInSeconds: 3600 },
                DeadLetterConfig: { Arn: dlqArn },
                Input: Match.serializedJson({
                    job: 'daily-report',
                    scheduledTime: '<aws.scheduler.scheduled-time>',
                    executionId: '<aws.scheduler.execution-id>',
                    attemptNumber: '<aws.scheduler.attempt-number>',
                }),
            }),
        });
    });

    test('heartbeat: rate expression without a time window, dead-lettered after 5 minutes', () => {
        template.hasResourceProperties('AWS::Scheduler::Schedule', {
            Name: 'example-test-heartbeat',
            ScheduleExpression: 'rate(30 minutes)',
            FlexibleTimeWindow: { Mode: 'OFF' },
            Target: Match.objectLike({
                RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 300 },
                DeadLetterConfig: { Arn: dlqArn },
            }),
        });
    });

    test('heartbeat can be created disabled', () => {
        const t = Template.fromStack(buildStack(testParams((p) => ({ ...p, heartbeat: { ...p.heartbeat, enabled: false } }))));
        t.hasResourceProperties('AWS::Scheduler::Schedule', { Name: 'example-test-heartbeat', State: 'DISABLED' });
    });

    test('one-time reminder: at() keeps the local wall clock and publishes to SNS with the default retry policy', () => {
        template.hasResourceProperties('AWS::Scheduler::Schedule', {
            Name: 'example-test-one-time-reminder',
            ScheduleExpression: 'at(2027-01-15T10:00:00)',
            ScheduleExpressionTimezone: 'Asia/Tokyo',
            Target: Match.objectLike({
                Arn: { Ref: Match.stringLikeRegexp('^NotificationTopic') },
                Input: 'Reminder from EventBridge Scheduler: review the monthly report.',
                // Not set in the code: these are the defaults the construct renders (185 attempts, 24 hours)
                RetryPolicy: { MaximumRetryAttempts: 185, MaximumEventAgeInSeconds: 86400 },
            }),
        });
    });

    test('ScheduleExpression.at() labels the UTC wall clock with the time zone (the pitfall atExpression avoids)', () => {
        const naive = scheduler.ScheduleExpression.at(new Date('2027-01-15T10:00:00+09:00'), cdk.TimeZone.ASIA_TOKYO);
        expect(naive.expressionString).toBe('at(2027-01-15T01:00:00)');
        expect(naive.timeZone?.timezoneName).toBe('Asia/Tokyo');
    });

    test('an at() value with an offset is rejected', () => {
        expect(() =>
            buildStack(
                testParams((p) => ({ ...p, oneTimeReminder: { at: '2027-01-15T10:00:00+09:00', message: 'x' } })),
            ),
        ).toThrow(/without offset/);
    });

    test('universal target calls ec2:stopInstances with the API request as input', () => {
        template.hasResourceProperties('AWS::Scheduler::Schedule', {
            Name: 'example-test-stop-instances',
            ScheduleExpression: 'cron(0 21 ? * MON-FRI *)',
            ScheduleExpressionTimezone: 'Asia/Tokyo',
            Target: Match.objectLike({
                Arn: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':scheduler:::aws-sdk:ec2:stopInstances']] },
                Input: Match.serializedJson({ InstanceIds: ['i-0123456789abcdef0'] }),
            }),
        });
    });

    test('optional schedules are not created when their parameters are omitted', () => {
        const t = Template.fromStack(
            buildStack(testParams((p) => ({ ...p, oneTimeReminder: undefined, stopInstances: undefined }))),
        );
        t.resourceCountIs('AWS::Scheduler::Schedule', 2);
    });
});
