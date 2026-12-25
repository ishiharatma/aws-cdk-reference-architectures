import { Match, Template } from 'aws-cdk-lib/assertions';
import { SAFE_KEY_PATTERN } from 'lib/constructs/batch-server-construct';
import { buildStack, testParams } from 'test/helpers';

/** The state machine definition as text (DefinitionString is a Fn::Join). */
function definitionText(template: Template): string {
    const machines = template.findResources('AWS::StepFunctions::StateMachine');
    return JSON.stringify(Object.values(machines)[0].Properties.DefinitionString);
}

describe('S3EventStepfunctionsBatchStack', () => {
    const template = Template.fromStack(buildStack());

    test('the bucket sends its events to EventBridge', () => {
        template.hasResourceProperties('Custom::S3BucketNotifications', {
            NotificationConfiguration: { EventBridgeConfiguration: {} },
        });
    });

    test('Object Created under the inbound prefix starts the workflow, with retries and a DLQ', () => {
        template.hasResourceProperties('AWS::Events::Rule', {
            EventPattern: {
                source: ['aws.s3'],
                'detail-type': ['Object Created'],
                detail: { bucket: { name: [Match.anyValue()] }, object: { key: [{ prefix: 'inbound/' }] } },
            },
            Targets: [
                Match.objectLike({
                    DeadLetterConfig: Match.anyValue(),
                    RetryPolicy: { MaximumEventAgeInSeconds: 3600, MaximumRetryAttempts: 10 },
                    InputTransformer: Match.objectLike({
                        InputPathsMap: Match.objectLike({ 'detail-bucket-name': '$.detail.bucket.name', 'detail-object-key': '$.detail.object.key' }),
                    }),
                }),
            ],
        });
    });

    test('the workflow sends the command and polls its status until it finishes', () => {
        const text = definitionText(template);
        expect(text).toContain(':states:::aws-sdk:ssm:sendCommand');
        expect(text).toContain(':states:::aws-sdk:ssm:getCommandInvocation');
        expect(text).toContain('Ssm.InvocationDoesNotExistException');
        for (const status of ['Success', 'Pending', 'InProgress', 'Delayed']) {
            expect(text).toContain(`\\"StringEquals\\":\\"${status}\\"`);
        }
        template.hasResourceProperties('AWS::StepFunctions::StateMachine', {
            TracingConfiguration: { Enabled: true },
            LoggingConfiguration: Match.objectLike({ Level: 'ALL', IncludeExecutionData: false }),
        });
    });

    test('the execution timeout is set, so a hung command ends as TimedOut', () => {
        expect(definitionText(template)).toContain('\\"TimeoutSeconds\\":3600');
    });

    test('the run time is limited by the document, and SendCommand only limits the delivery', () => {
        template.hasResourceProperties('AWS::SSM::Document', {
            Content: Match.objectLike({
                mainSteps: [Match.objectLike({ inputs: Match.objectLike({ timeoutSeconds: '1800' }) })],
            }),
        });
        expect(definitionText(template)).toContain('\\"TimeoutSeconds\\":600');
    });

    test('the command comment does not contain the key, which can exceed the 100-character limit', () => {
        const text = definitionText(template);
        expect(text).toContain("States.Format('batch for S3 event {}', $.eventId)");
    });

    test('the document only accepts keys that cannot break out of the shell quotes', () => {
        template.hasResourceProperties('AWS::SSM::Document', {
            DocumentType: 'Command',
            Content: Match.objectLike({
                parameters: Match.objectLike({ key: Match.objectLike({ allowedPattern: SAFE_KEY_PATTERN }) }),
            }),
        });
        const pattern = new RegExp(SAFE_KEY_PATTERN);
        expect(pattern.test('inbound/2026/12/orders-001.csv')).toBe(true);
        for (const unsafe of ["inbound/a'b.csv", 'inbound/$(id).csv', 'inbound/a b.csv', 'inbound/`id`.csv', 'inbound/a;b.csv']) {
            expect(pattern.test(unsafe)).toBe(false);
        }
    });

    test('document patterns stay within the RE2 repeat limit of 1000 that Systems Manager enforces', () => {
        const documents = template.findResources('AWS::SSM::Document');
        const patterns = [...JSON.stringify(documents).matchAll(/"allowedPattern":"([^"]*)"/g)].map((match) => match[1]);
        expect(patterns).toHaveLength(2);
        for (const pattern of patterns) {
            const repeats = [...pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)].flatMap((match) => [match[1], match[2]]);
            expect(repeats.filter(Boolean).every((count) => Number(count) <= 1000)).toBe(true);
        }
    });

    test('the batch server reads only the inbound prefix and writes only the output prefix', () => {
        const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
        expect(policies).toMatch(/\/inbound\/\*/);
        expect(policies).toMatch(/\/processed\/\*/);
        template.hasResourceProperties('AWS::EC2::Instance', {
            BlockDeviceMappings: [Match.objectLike({ Ebs: Match.objectLike({ Encrypted: true }) })],
        });
        template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
            LaunchTemplateData: Match.objectLike({ MetadataOptions: { HttpTokens: 'required' } }),
        });
        template.resourceCountIs('AWS::EC2::NatGateway', 0);
        template.resourceCountIs('AWS::EC2::VPCEndpoint', 5);
    });

    test.each([
        ['batch-failed', 'ExecutionsFailed'],
        ['batch-timed-out', 'ExecutionsTimedOut'],
    ])('the %s alarm watches %s', (name, metric) => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: `example-test-${name}`,
            MetricName: metric,
            AlarmActions: Match.anyValue(),
            OKActions: Match.anyValue(),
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

    test('the not-started alarm watches the DLQ', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-batch-not-started',
            Namespace: 'AWS/SQS',
            MetricName: 'ApproximateNumberOfMessagesVisible',
        });
    });

    test('the no-arrival alarm treats missing data as breaching', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-batch-no-arrival',
            MetricName: 'ExecutionsStarted',
            EvaluationPeriods: 24,
            TreatMissingData: 'breaching',
        });
        const withoutArrival = Template.fromStack(buildStack(testParams({ expectedArrivalHours: undefined })));
        const names = Object.values(withoutArrival.findResources('AWS::CloudWatch::Alarm')).map((a) => a.Properties.AlarmName);
        expect(names).not.toContain('example-test-batch-no-arrival');
    });

    test.each([
        ['an output prefix inside the inbound prefix', { outputPrefix: 'inbound/done/' }, /overlap/],
        ['an absolute prefix', { inboundPrefix: '/inbound/' }, /inboundPrefix/],
        ['an execution timeout shorter than the command timeout', { executionTimeoutMinutes: 10, commandTimeoutSeconds: 1800 }, /executionTimeoutMinutes/],
        ['a poll interval under 5 seconds', { pollIntervalSeconds: 1 }, /pollIntervalSeconds/],
        ['an arrival window over 24 hours', { expectedArrivalHours: 48 }, /expectedArrivalHours/],
    ])('rejects %s', (_name, override, message) => {
        expect(() => buildStack(testParams(override))).toThrow(message);
    });
});
