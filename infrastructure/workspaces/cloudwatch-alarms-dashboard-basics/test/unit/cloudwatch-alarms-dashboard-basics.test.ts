/* eslint-disable @typescript-eslint/no-explicit-any */
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

/** Returns the properties of the one alarm whose name ends with the suffix. */
function alarmByName(template: Template, suffix: string): any {
    const alarms = template.findResources('AWS::CloudWatch::Alarm', {
        Properties: { AlarmName: `example-test-cw-sample-${suffix}` },
    });
    const values = Object.values(alarms);
    expect(values).toHaveLength(1);
    return values[0].Properties;
}

describe('CloudWatchBasicsStack', () => {
    const template = Template.fromStack(buildStack());

    test('the sample function runs python3.15 on arm64 and writes to its own log group', () => {
        template.hasResourceProperties('AWS::Lambda::Function', {
            FunctionName: 'example-test-cw-sample',
            Runtime: 'python3.15',
            Architectures: ['arm64'],
            LoggingConfig: { LogGroup: { Ref: Match.stringLikeRegexp('LogGroup') } },
            Environment: { Variables: { METRIC_NAMESPACE: 'Example/CloudWatchBasics', SAMPLE_ERROR_PERCENT: '10' } },
        });
        template.hasResourceProperties('AWS::Logs::LogGroup', {
            LogGroupName: '/aws/lambda/example-test-cw-sample',
            RetentionInDays: 14,
        });
    });

    test('the execution role has no managed policy and no cloudwatch:PutMetricData (EMF needs none)', () => {
        template.hasResourceProperties('AWS::IAM::Role', { ManagedPolicyArns: Match.absent() });
        const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
        expect(policies).not.toContain('cloudwatch:PutMetricData');
        expect(policies).toContain('logs:PutLogEvents');
    });

    test('a schedule generates sample traffic every minute', () => {
        template.hasResourceProperties('AWS::Events::Rule', {
            ScheduleExpression: 'rate(1 minute)',
            Targets: [Match.objectLike({ RetryPolicy: { MaximumRetryAttempts: 0 } })],
        });
    });

    test('static threshold alarm uses M out of N and treats missing data as not breaching', () => {
        const p = alarmByName(template, 'errors');
        expect(p).toMatchObject({
            MetricName: 'Errors',
            Namespace: 'AWS/Lambda',
            Statistic: 'Sum',
            Period: 300,
            Threshold: 5,
            EvaluationPeriods: 3,
            DatapointsToAlarm: 2,
            ComparisonOperator: 'GreaterThanOrEqualToThreshold',
            TreatMissingData: 'notBreaching',
        });
    });

    test('error rate alarm is a metric math expression guarded against division by zero', () => {
        const p = alarmByName(template, 'error-rate');
        expect(p.Threshold).toBe(20);
        expect(p.Metrics).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ Expression: 'IF(invocations > 0, 100 * errors / invocations, 0)', ReturnData: true }),
                expect.objectContaining({ Id: 'errors', ReturnData: false }),
                expect.objectContaining({ Id: 'invocations', ReturnData: false }),
            ]),
        );
    });

    test('anomaly detection alarm uses ThresholdMetricId instead of Threshold and ignores missing data', () => {
        const p = alarmByName(template, 'duration-anomaly');
        expect(p.Threshold).toBeUndefined();
        expect(p.ThresholdMetricId).toBe('expr_1');
        expect(p.ComparisonOperator).toBe('GreaterThanUpperThreshold');
        expect(p.TreatMissingData).toBe('ignore');
        expect(p.Metrics).toEqual(
            expect.arrayContaining([expect.objectContaining({ Id: 'expr_1', Expression: 'ANOMALY_DETECTION_BAND(m0, 2)' })]),
        );
        // The model is created by the alarm itself: no separate AnomalyDetector resource
        template.resourceCountIs('AWS::CloudWatch::AnomalyDetector', 0);
    });

    test('metric filter turns ERROR log lines into a custom metric with a default value of 0', () => {
        template.hasResourceProperties('AWS::Logs::MetricFilter', {
            FilterPattern: '{ $.level = "ERROR" }',
            MetricTransformations: [
                { MetricNamespace: 'Example/CloudWatchBasics', MetricName: 'ErrorLogLines', MetricValue: '1', DefaultValue: 0, Unit: 'Count' },
            ],
        });
        const p = alarmByName(template, 'error-log-lines');
        expect(p).toMatchObject({ MetricName: 'ErrorLogLines', Namespace: 'Example/CloudWatchBasics', TreatMissingData: 'notBreaching' });
    });

    test('heartbeat alarm on the EMF custom metric treats missing data as breaching', () => {
        const p = alarmByName(template, 'no-orders');
        expect(p).toMatchObject({
            MetricName: 'OrdersProcessed',
            Namespace: 'Example/CloudWatchBasics',
            Dimensions: [{ Name: 'Service', Value: 'orders' }],
            ComparisonOperator: 'LessThanThreshold',
            Threshold: 1,
            TreatMissingData: 'breaching',
        });
    });

    test('every alarm notifies the topic on ALARM and on OK', () => {
        const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'));
        expect(alarms).toHaveLength(5);
        for (const alarm of alarms) {
            expect(alarm.Properties.AlarmActions).toEqual([{ Ref: expect.stringMatching(/^AlarmTopic/) }]);
            expect(alarm.Properties.OKActions).toEqual(alarm.Properties.AlarmActions);
        }
    });

    test('the topic is encrypted with a CMK that CloudWatch may use, and its policy lets CloudWatch publish over SSL', () => {
        template.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: { 'Fn::GetAtt': [Match.stringLikeRegexp('AlarmTopicKey'), 'Arn'] } });
        template.hasResourceProperties('AWS::KMS::Key', {
            EnableKeyRotation: true,
            KeyPolicy: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Sid: 'AllowCloudWatchAlarmsToUseTheKey',
                        Principal: { Service: 'cloudwatch.amazonaws.com' },
                        Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                    }),
                ]),
            },
        });
        template.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: 'AllowPublishThroughSSLOnly', Effect: 'Deny' }),
                    Match.objectLike({
                        Sid: 'AllowCloudWatchAlarmsPublish',
                        Effect: 'Allow',
                        Principal: { Service: 'cloudwatch.amazonaws.com' },
                        Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } },
                    }),
                ]),
            },
        });
        template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
    });

    test('the Logs Insights query is saved for the log group', () => {
        template.hasResourceProperties('AWS::Logs::QueryDefinition', {
            Name: 'example-test/cw-basics/recent-errors',
            LogGroupNames: [{ Ref: Match.stringLikeRegexp('LogGroup') }],
            QueryString: 'fields @timestamp, level, message, orderId\n| filter level = "ERROR"\n| sort @timestamp desc\n| limit 50',
        });
    });

    test('the dashboard has text, alarm status, graph, single value and log query widgets', () => {
        const dashboards = Object.values(template.findResources('AWS::CloudWatch::Dashboard'));
        expect(dashboards).toHaveLength(1);
        expect(dashboards[0].Properties.DashboardName).toBe('example-test-cw-basics');
        const body = JSON.stringify(dashboards[0].Properties.DashboardBody);
        for (const type of ['text', 'alarm', 'metric', 'log']) {
            expect(body).toContain(`\\"type\\":\\"${type}\\"`);
        }
        expect(body).toContain('singleValue');
        expect(body).toContain('ANOMALY_DETECTION_BAND');
        expect(body).toContain('-PT3H');
    });

    test('no e-mail subscription when notificationEmail is not set', () => {
        const t = Template.fromStack(buildStack(testParams((p) => ({ ...p, alarms: { ...p.alarms, notificationEmail: undefined } }))));
        t.resourceCountIs('AWS::SNS::Subscription', 0);
    });

    test('datapointsToAlarm larger than evaluationPeriods fails at synth', () => {
        expect(() =>
            buildStack(testParams((p) => ({ ...p, alarms: { ...p.alarms, window: { periodMinutes: 5, evaluationPeriods: 2, datapointsToAlarm: 3 } } }))),
        ).toThrow(/datapointsToAlarm \(3\) must be between 1 and evaluationPeriods \(2\)/);
    });

    test('a log retention CloudWatch Logs does not accept fails at synth', () => {
        expect(() => buildStack(testParams((p) => ({ ...p, logRetentionDays: 10 })))).toThrow(/logRetentionDays 10/);
    });
});
