import { Match, Template } from 'aws-cdk-lib/assertions';
import { LAMBDA_TRANSIENT_ERRORS, TRANSIENT_VALIDATION_ERROR } from 'lib/stacks/stepfunctions-basics-stack';
import { buildStack, definitionOf, testParams } from 'test/helpers';

describe('Order-flow state machine', () => {
    const template = Template.fromStack(buildStack());
    const asl = definitionOf(template);
    const states = asl.States;

    test('is a Standard workflow with JSONata, X-Ray tracing, a timeout and logging', () => {
        template.hasResourceProperties('AWS::StepFunctions::StateMachine', {
            StateMachineName: 'example-test-order-flow',
            StateMachineType: 'STANDARD',
            TracingConfiguration: { Enabled: true },
            LoggingConfiguration: {
                Level: 'ALL',
                IncludeExecutionData: true,
                Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: Match.anyValue() } }],
            },
        });
        expect(asl.QueryLanguage).toBe('JSONata');
        expect(asl.TimeoutSeconds).toBe(300);
        template.hasResourceProperties('AWS::Logs::LogGroup', {
            LogGroupName: '/aws/vendedlogs/states/example-test-order-flow',
            RetentionInDays: 14,
        });
    });

    test('logging level follows the parameter', () => {
        const t = Template.fromStack(
            buildStack(testParams((p) => ({ ...p, logging: { ...p.logging, level: 'ERROR', includeExecutionData: false } }))),
        );
        t.hasResourceProperties('AWS::StepFunctions::StateMachine', {
            LoggingConfiguration: { Level: 'ERROR', IncludeExecutionData: false },
        });
    });

    test('flow: Pass → Lambda → Choice → Parallel → Wait → Succeed, rejection to Fail', () => {
        expect(asl.StartAt).toBe('ReceiveOrder');
        expect(states.ReceiveOrder.Type).toBe('Pass');
        expect(states.ReceiveOrder.Assign).toEqual({ orderId: '{% $states.input.orderId %}' });
        expect(states.ReceiveOrder.Next).toBe('ValidateOrder');
        expect(states.ValidateOrder.Resource).toMatch(/:states:::lambda:invoke$/);
        expect(states.ValidateOrder.Next).toBe('IsOrderValid');
        expect(states.IsOrderValid.Type).toBe('Choice');
        expect(states.IsOrderValid.Choices).toEqual([
            { Condition: '{% $states.input.validation.valid = true %}', Next: 'PersistOrder' },
        ]);
        expect(states.IsOrderValid.Default).toBe('OrderRejected');
        expect(states.OrderRejected).toMatchObject({ Type: 'Fail', Error: 'OrderRejected' });
        expect(states.PersistOrder.Type).toBe('Parallel');
        expect(states.PersistOrder.Branches).toHaveLength(2);
        expect(states.PersistOrder.Next).toBe('WaitForConfirmation');
        expect(states.WaitForConfirmation).toMatchObject({ Type: 'Wait', Seconds: 10, Next: 'OrderAccepted' });
        expect(states.OrderAccepted.Type).toBe('Succeed');
    });

    test('Lambda retries are explicit, with exponential backoff, a cap and full jitter', () => {
        const retry = states.ValidateOrder.Retry;
        expect(retry).toHaveLength(2);
        expect(retry[0].ErrorEquals).toEqual(LAMBDA_TRANSIENT_ERRORS);
        expect(retry[1].ErrorEquals).toEqual([TRANSIENT_VALIDATION_ERROR]);
        for (const r of retry) {
            expect(r).toMatchObject({ IntervalSeconds: 2, MaxAttempts: 3, BackoffRate: 2, MaxDelaySeconds: 10, JitterStrategy: 'FULL' });
        }
    });

    test('technical failures are caught and published to SNS before the Fail state', () => {
        for (const name of ['ValidateOrder', 'PersistOrder']) {
            expect(states[name].Catch).toEqual([
                { ErrorEquals: ['States.ALL'], Next: 'NotifyFailure', Output: '{% $states.errorOutput %}' },
            ]);
        }
        expect(states.NotifyFailure.Resource).toMatch(/:states:::sns:publish$/);
        expect(states.NotifyFailure.Next).toBe('OrderFailed');
        expect(states.OrderFailed).toMatchObject({ Type: 'Fail', Error: 'OrderFlowFailed' });
    });

    test('DynamoDB is written without Lambda: optimized PutItem and an SDK putItem inside a Map', () => {
        const [header, lines] = states.PersistOrder.Branches;
        const save = header.States.SaveOrderHeader;
        expect(save.Resource).toMatch(/:states:::dynamodb:putItem$/);
        expect(save.Arguments.Item.pk).toEqual({ S: '{% "ORDER#" & $orderId %}' });
        expect(save.Retry[0]).toMatchObject({ ErrorEquals: ['States.TaskFailed'], MaxAttempts: 5, JitterStrategy: 'FULL' });

        const map = lines.States.SaveOrderLines;
        expect(map.Type).toBe('Map');
        expect(map.Items).toBe('{% $states.input.order.items %}');
        expect(map.MaxConcurrency).toBe(5);
        const put = map.ItemProcessor.States.PutOrderLine;
        expect(put.Resource).toMatch(/:states:::aws-sdk:dynamodb:putItem$/);
        expect(put.Arguments.Item.sk).toEqual({ S: '{% "LINE#" & $states.input.line.sku %}' });
    });

    test('state machine role: least privilege (Match.arrayWith keeps statement order) on the table, the function, the topic and its key', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Action: 'sns:Publish', Resource: { Ref: Match.stringLikeRegexp('NotificationTopic') } }),
                    Match.objectLike({ Action: 'dynamodb:PutItem', Effect: 'Allow' }),
                    Match.objectLike({ Action: 'dynamodb:putItem', Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('OrdersTable'), 'Arn'] } }),
                    Match.objectLike({ Action: ['kms:Decrypt', 'kms:GenerateDataKey*'], Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('NotificationTopicKey'), 'Arn'] } }),
                ]),
            },
            Roles: [{ Ref: Match.stringLikeRegexp('OrderFlowStateMachineRole') }],
        });
    });
});

describe('Supporting resources', () => {
    const template = Template.fromStack(buildStack());

    test('orders table is on-demand with PITR and a pk/sk key', () => {
        template.hasResourceProperties('AWS::DynamoDB::Table', {
            TableName: 'example-test-order-flow-orders',
            BillingMode: 'PAY_PER_REQUEST',
            KeySchema: [
                { AttributeName: 'pk', KeyType: 'HASH' },
                { AttributeName: 'sk', KeyType: 'RANGE' },
            ],
            PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        });
    });

    test('validation function is Python with JSON logs, X-Ray and its own log group', () => {
        template.hasResourceProperties('AWS::Lambda::Function', {
            FunctionName: 'example-test-validate-order',
            Runtime: 'python3.15',
            TracingConfig: { Mode: 'Active' },
            LoggingConfig: { LogFormat: 'JSON', LogGroup: { Ref: Match.stringLikeRegexp('ValidateOrderLogGroup') } },
        });
    });

    test('topic is KMS encrypted, SSL only, lets CloudWatch alarms publish and has the e-mail subscription', () => {
        template.hasResourceProperties('AWS::SNS::Topic', {
            TopicName: 'example-test-order-flow-notifications',
            KmsMasterKeyId: { 'Fn::GetAtt': [Match.stringLikeRegexp('NotificationTopicKey'), 'Arn'] },
        });
        template.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
                    Match.objectLike({ Sid: 'AllowCloudWatchAlarmsPublish', Principal: { Service: 'cloudwatch.amazonaws.com' } }),
                ]),
            },
        });
        template.hasResourceProperties('AWS::KMS::Key', {
            EnableKeyRotation: true,
            KeyPolicy: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: 'AllowCloudWatchAlarmsToUseTheKey', Principal: { Service: 'cloudwatch.amazonaws.com' } }),
                ]),
            },
        });
        template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
    });

    test('no e-mail subscription without notificationEmail', () => {
        const t = Template.fromStack(buildStack(testParams((p) => ({ ...p, notificationEmail: undefined }))));
        t.resourceCountIs('AWS::SNS::Subscription', 0);
    });

    test('alarm on failed + timed out + aborted executions notifies the topic', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-order-flow-executions-failed',
            Threshold: 1,
            EvaluationPeriods: 1,
            ComparisonOperator: 'GreaterThanOrEqualToThreshold',
            TreatMissingData: 'notBreaching',
            AlarmActions: [{ Ref: Match.stringLikeRegexp('NotificationTopic') }],
            OKActions: [{ Ref: Match.stringLikeRegexp('NotificationTopic') }],
            Metrics: Match.arrayWith([
                Match.objectLike({ Expression: 'failed + timedout + aborted', ReturnData: true }),
                Match.objectLike({ Id: 'failed', MetricStat: Match.objectLike({ Metric: Match.objectLike({ MetricName: 'ExecutionsFailed', Namespace: 'AWS/States' }), Stat: 'Sum' }) }),
            ]),
        });
    });
});
