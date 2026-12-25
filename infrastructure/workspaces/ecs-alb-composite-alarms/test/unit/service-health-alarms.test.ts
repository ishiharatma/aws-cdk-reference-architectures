import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

/** Resources of a template, as returned by `findResources`. */
type Resources = Record<string, { Properties: Record<string, unknown> }>;

/** Alarm rule (as JSON text) of every composite alarm, by alarm name. */
function compositeRules(template: Template): Record<string, string> {
    const composites = template.findResources('AWS::CloudWatch::CompositeAlarm') as Resources;
    const rules: Record<string, string> = {};
    for (const resource of Object.values(composites)) {
        const name = resource.Properties.AlarmName as string;
        rules[name] = JSON.stringify(resource.Properties.AlarmRule);
    }
    return rules;
}

describe('ServiceHealthAlarmsConstruct', () => {
    const template = Template.fromStack(buildStack());
    const rules = compositeRules(template);

    test('only composite alarms and the 5xx rate alarm notify', () => {
        expect(Object.keys(rules).sort()).toEqual([
            'example-test-alb-public-elb-5xx',
            'example-test-ecs-web-ap-northeast-1a-az-skew',
            'example-test-ecs-web-ap-northeast-1c-az-skew',
            'example-test-ecs-web-partially-degraded',
            'example-test-ecs-web-service-down',
        ]);
        const metricAlarms = template.findResources('AWS::CloudWatch::Alarm') as Resources;
        const notifying = Object.values(metricAlarms)
            .filter((alarm) => alarm.Properties.AlarmActions !== undefined)
            .map((alarm) => alarm.Properties.AlarmName);
        expect(notifying).toEqual(['example-test-alb-public-target-5xx-rate']);
    });

    test('partial degradation, AZ skew and ELB 5xx are suppressed while the service was recently down', () => {
        for (const name of [
            'example-test-ecs-web-partially-degraded',
            'example-test-ecs-web-ap-northeast-1a-az-skew',
            'example-test-alb-public-elb-5xx',
        ]) {
            expect(rules[name]).toContain('NOT ((ALARM(');
            expect(rules[name]).toContain('RecentlyNoHealthy');
        }
        expect(rules['example-test-ecs-web-service-down']).not.toContain('NOT');
    });

    test('the suppression input alarms on a single minute without a healthy target, with missing data filled with 0', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-alb-public-recently-no-healthy-target',
            EvaluationPeriods: 15,
            DatapointsToAlarm: 1,
            Metrics: Match.arrayWith([Match.objectLike({ Expression: 'FILL(healthy, 0)' })]),
        });
    });

    test('the 5xx rate is 0 below the minimum request count', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-alb-public-target-5xx-rate',
            Threshold: 10,
            Metrics: Match.arrayWith([
                Match.objectLike({ Expression: 'IF(requests >= 50, 100 * FILL(target5xx, 0) / requests, 0)' }),
            ]),
        });
    });

    test('missing data is breaching for "no healthy target" inputs', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-alb-public-no-healthy-target',
            TreatMissingData: 'breaching',
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-alb-public-ap-northeast-1a-no-healthy-target',
            TreatMissingData: 'breaching',
        });
    });

    test('notifying alarms send both ALARM and OK, and their descriptions carry the first response and runbook', () => {
        template.hasResourceProperties('AWS::CloudWatch::CompositeAlarm', {
            AlarmName: 'example-test-ecs-web-service-down',
            AlarmActions: Match.anyValue(),
            OKActions: Match.anyValue(),
            AlarmDescription: Match.stringLikeRegexp('First response: .*\\nRunbook: https://example.com/runbooks/web-service'),
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-alb-public-unhealthy-target',
            AlarmDescription: Match.stringLikeRegexp('Notification: none \\(input of a composite alarm\\)'),
        });
    });

    test('with one task there are no AZ-skew alarms', () => {
        const single = Template.fromStack(
            buildStack(testParams((p) => ({ ...p, service: { ...p.service, desiredCount: 1 } }))),
        );
        expect(Object.keys(compositeRules(single)).filter((name) => name.endsWith('az-skew'))).toEqual([]);
    });

    test('with a schedule, service down, AZ skew and ELB 5xx fire only while the service is scheduled up', () => {
        const scheduled = Template.fromStack(
            buildStack(
                testParams((p) => ({
                    ...p,
                    service: {
                        ...p.service,
                        schedule: { timeZone: 'Asia/Tokyo', startCron: 'cron(0 9 ? * MON-FRI *)', stopCron: 'cron(0 21 ? * MON-FRI *)' },
                    },
                })),
            ),
        );
        const scheduledRules = compositeRules(scheduled);
        for (const name of ['example-test-ecs-web-service-down', 'example-test-ecs-web-ap-northeast-1a-az-skew', 'example-test-alb-public-elb-5xx']) {
            expect(scheduledRules[name]).toContain('ScheduledUp');
        }
        expect(scheduledRules['example-test-ecs-web-partially-degraded']).not.toContain('ScheduledUp');
        scheduled.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-ecs-web-scheduled-up',
            Namespace: 'ECS/ContainerInsights',
            MetricName: 'DesiredTaskCount',
            TreatMissingData: 'notBreaching',
            AlarmActions: Match.absent(),
        });
        scheduled.resourceCountIs('AWS::ApplicationAutoScaling::ScalableTarget', 1);
    });

    test.each([
        ['suppressAfterDownMinutes shorter than serviceDownMinutes', { suppressAfterDownMinutes: 1, serviceDownMinutes: 2 }, /suppressAfterDownMinutes/],
        ['a 5xx rate of 100%', { target5xxRatePercent: 100 }, /target5xxRatePercent/],
        ['an evaluation window over 60 minutes', { azSkewMinutes: 61 }, /azSkewMinutes/],
    ])('rejects %s', (_name, thresholds, message) => {
        expect(() =>
            buildStack(testParams((p) => ({ ...p, thresholds: { ...p.thresholds, ...thresholds } }))),
        ).toThrow(message);
    });
});

describe('EcsEventNotificationsConstruct', () => {
    const template = Template.fromStack(buildStack());

    test('notifies WARN/ERROR service actions and failed deployments of the cluster, with a DLQ', () => {
        template.hasResourceProperties('AWS::Events::Rule', {
            EventPattern: Match.objectLike({
                'detail-type': ['ECS Service Action'],
                detail: Match.objectLike({ eventType: ['WARN', 'ERROR'] }),
            }),
            Targets: Match.arrayWith([Match.objectLike({ DeadLetterConfig: Match.anyValue() })]),
        });
        template.hasResourceProperties('AWS::Events::Rule', {
            EventPattern: Match.objectLike({
                'detail-type': ['ECS Deployment State Change'],
                detail: Match.objectLike({ eventName: ['SERVICE_DEPLOYMENT_FAILED'] }),
            }),
        });
    });

    test('CloudWatch alarms may publish to the topic, whose policy replaces the default one', () => {
        template.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: Match.objectLike({
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Effect: 'Allow',
                        Action: 'sns:Publish',
                        Principal: { Service: 'cloudwatch.amazonaws.com' },
                    }),
                ]),
            }),
        });
    });

    test('the alarm topic is encrypted with a key that CloudWatch and EventBridge may use', () => {
        template.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: Match.anyValue() });
        template.hasResourceProperties('AWS::KMS::Key', {
            KeyPolicy: Match.objectLike({
                Statement: Match.arrayWith([
                    Match.objectLike({ Principal: { Service: 'cloudwatch.amazonaws.com' } }),
                    Match.objectLike({ Principal: { Service: 'events.amazonaws.com' } }),
                ]),
            }),
        });
    });
});
