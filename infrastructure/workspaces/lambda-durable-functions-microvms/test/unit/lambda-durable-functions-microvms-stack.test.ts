import { Match, Template } from 'aws-cdk-lib/assertions';
import * as cdk from 'aws-cdk-lib';
import {
  AGENT_PORT,
  MICROVM_MAX_LIFETIME_SECONDS,
  microvmLifetime,
} from 'lib/stacks/lambda-durable-functions-microvms-stack';
import { buildStack } from '../helpers/stack';

const template = Template.fromStack(buildStack());

describe('MicroVM image', () => {
  test('uses the AWS-managed internet egress connector and the agent port for hooks', () => {
    template.hasResourceProperties('AWS::Lambda::MicrovmImage', {
      BaseImageArn: 'arn:aws:lambda:ap-northeast-1:aws:microvm-image:al2023-1',
      EgressNetworkConnectors: [
        {
          'Fn::Join': [
            '',
            Match.arrayWith([
              Match.stringLikeRegexp(':aws:network-connector:aws-network-connector:INTERNET_EGRESS$'),
            ]),
          ],
        },
      ],
      Hooks: Match.objectLike({
        Port: AGENT_PORT,
        MicrovmHooks: Match.objectLike({
          Run: 'ENABLED',
          Suspend: 'ENABLED',
          Resume: 'ENABLED',
          Terminate: 'ENABLED',
        }),
        MicrovmImageHooks: Match.objectLike({ Ready: 'ENABLED', Validate: 'ENABLED' }),
      }),
      // AWS_REGION is reserved; the agent reads its Region from this variable.
      EnvironmentVariables: [{ Key: 'CALLBACK_REGION', Value: 'ap-northeast-1' }],
      // Needed by the agent to block the metadata endpoint for job commands.
      AdditionalOsCapabilities: ['ALL'],
    });
  });

  test('execution role may only send callbacks of the workflow function', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyName: Match.stringLikeRegexp('^MicrovmExecutionRoleDefaultPolicy'),
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: [
              'lambda:SendDurableExecutionCallbackSuccess',
              'lambda:SendDurableExecutionCallbackFailure',
              'lambda:SendDurableExecutionCallbackHeartbeat',
            ],
            Resource: { 'Fn::Join': ['', [{ 'Fn::GetAtt': [Match.stringLikeRegexp('^WorkflowFunction'), 'Arn'] }, ':*']] },
          }),
        ]),
      },
    });
  });
});

describe('Workflow function', () => {
  const workflow = () =>
    template.findResources('AWS::Lambda::Function', {
      Properties: { FunctionName: 'test-test-ldfm-sandbox-job-workflow' },
    });

  test('is a durable function with a DLQ and MicroVM settings in its environment', () => {
    const [fn] = Object.values(workflow());
    expect(fn.Properties.DurableConfig).toEqual({ ExecutionTimeout: 86400, RetentionPeriodInDays: 7 });
    expect(fn.Properties.DeadLetterConfig).toBeDefined();
    const vars = fn.Properties.Environment.Variables;
    expect(vars).toMatchObject({
      MICROVM_AGENT_PORT: String(AGENT_PORT),
      MICROVM_MAX_DURATION_SECONDS: String(80 * 60 + 2 * 120 + 300),
      MICROVM_MAX_IDLE_SECONDS: String(10 * 60 + 120),
      MICROVM_SUSPENDED_SECONDS: String(60 * 60 + 300),
      APPROVAL_TIMEOUT_MINUTES: '60',
      HEARTBEAT_INTERVAL_SECONDS: '30',
    });
    expect(vars.MICROVM_IMAGE_ARN['Fn::GetAtt'][0]).toMatch(/^SandboxImage/);
    expect(vars.MICROVM_IMAGE_ARN['Fn::GetAtt'][1]).toBe('ImageArn');
  });

  test('can drive MicroVMs, pass the execution role and the AWS-managed connectors', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyName: Match.stringLikeRegexp('^WorkflowFunctionServiceRoleDefaultPolicy'),
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'MicrovmDataPlane',
            Action: [
              'lambda:RunMicrovm',
              'lambda:GetMicrovm',
              'lambda:SuspendMicrovm',
              'lambda:ResumeMicrovm',
              'lambda:TerminateMicrovm',
              'lambda:CreateMicrovmAuthToken',
            ],
            Resource: '*',
          }),
          Match.objectLike({
            Action: 'iam:PassRole',
            Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^MicrovmExecutionRole'), 'Arn'] },
          }),
          Match.objectLike({ Action: 'lambda:PassNetworkConnector' }),
        ]),
      },
    });
  });

  test('new executions start on the live alias', () => {
    template.hasResourceProperties('AWS::Lambda::Alias', { Name: 'live' });
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'test-test-ldfm-start-job',
      Environment: {
        Variables: Match.objectLike({ WORKFLOW_FUNCTION_ARN: { Ref: Match.stringLikeRegexp('^WorkflowLiveAlias') } }),
      },
    });
  });

  test('old versions are retained for in-flight executions', () => {
    const versions = template.findResources('AWS::Lambda::Version');
    expect(Object.values(versions).every((v) => v.DeletionPolicy === 'Retain')).toBe(true);
  });
});

describe('API', () => {
  test('every method is IAM-authorized', () => {
    const methods = Object.values(template.findResources('AWS::ApiGateway::Method'));
    expect(methods).toHaveLength(3);
    methods.forEach((m) => expect(m.Properties.AuthorizationType).toBe('AWS_IAM'));
  });

  test('POST /jobs validates both commands', () => {
    template.hasResourceProperties('AWS::ApiGateway::Model', {
      Schema: Match.objectLike({
        required: ['planCommand', 'applyCommand'],
        additionalProperties: false,
      }),
    });
  });
});

describe('Operations', () => {
  test('CloudWatch alarms can publish to the alarm topic, which enforceSSL would otherwise deny', () => {
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      Topics: [{ Ref: Match.stringLikeRegexp('AlertTopic') }],
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Principal: { Service: 'cloudwatch.amazonaws.com' },
            Action: 'sns:Publish',
            Resource: { Ref: Match.stringLikeRegexp('AlertTopic') },
            Condition: { StringEquals: { 'aws:SourceAccount': Match.anyValue() } },
          }),
        ]),
      },
    });
  });

  test('abnormal durable executions and DLQ messages raise alerts', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: Match.objectLike({
        'detail-type': ['Durable Execution Status Change'],
        detail: Match.objectLike({ status: ['FAILED', 'TIMED_OUT', 'STOPPED'] }),
      }),
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'test-test-ldfm-workflow-dlq-not-empty',
    });
  });
});

describe('microvmLifetime', () => {
  test('covers plan, approval and apply plus margins', () => {
    expect(
      microvmLifetime({
        planTimeoutMinutes: 5,
        approvalTimeoutMinutes: 30,
        applyTimeoutMinutes: 15,
        heartbeatIntervalSeconds: 30,
      })
    ).toEqual({
      maximumDurationSeconds: 50 * 60 + 240 + 300,
      maxIdleSeconds: 15 * 60 + 120,
      suspendedSeconds: 30 * 60 + 300,
    });
  });

  test('rejects timing that does not fit one MicroVM lifetime', () => {
    expect(() =>
      microvmLifetime({
        planTimeoutMinutes: 10,
        approvalTimeoutMinutes: 8 * 60,
        applyTimeoutMinutes: 10,
        heartbeatIntervalSeconds: 30,
      })
    ).toThrow(String(MICROVM_MAX_LIFETIME_SECONDS));
  });

  test('the stack refuses an execution timeout shorter than the MicroVM lifetime', () => {
    expect(() =>
      buildStack(new cdk.App(), {
        workflow: { executionTimeoutDays: 0.01, retentionDays: 7, invocationTimeoutSeconds: 300 },
      })
    ).toThrow('executionTimeoutDays');
  });
});
