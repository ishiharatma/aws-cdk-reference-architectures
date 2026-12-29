/* eslint-disable @typescript-eslint/no-explicit-any */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import {
  FAILURE_MODES,
  MAX_DEPLOY_DELAY_SECONDS,
  canaryNames,
  resolveCanarySettings,
} from 'lib/canary-settings';
import { CanaryAppStack } from 'lib/stacks/canary-app-stack';
import { validateAlarmParams } from 'lib/stacks/rollback-alarms-stack';
import { buildStage, envName, projectName, testParams } from '../helpers/stack';

const names = canaryNames('test', 'test');

const appTemplate = (canary = {}) => Template.fromStack(buildStage({ canary }).appStack);
const alarmsTemplate = () => Template.fromStack(buildStage().alarmsStack);

const logicalIdOf = (template: Template, type: string, props: Record<string, unknown>) => {
  const found = template.findResources(type, { Properties: props });
  const ids = Object.keys(found);
  expect(ids).toHaveLength(1);
  return ids[0];
};

describe('resolveCanarySettings (context values)', () => {
  test('defaults to a healthy canary with no delay', () => {
    expect(resolveCanarySettings()).toEqual({
      failureMode: 'none',
      deployDelaySeconds: 0,
      revision: 'v1',
    });
  });

  test('accepts the strings that -c passes', () => {
    expect(
      resolveCanarySettings({ failureMode: 'error', deployDelaySeconds: '240', revision: 'r2' })
    ).toEqual({ failureMode: 'error', deployDelaySeconds: 240, revision: 'r2' });
  });

  test.each(['crash', '', 'ERROR'])('rejects failureMode %p', (failureMode) => {
    expect(() => resolveCanarySettings({ failureMode })).toThrow(/failureMode/);
  });

  test.each(['-1', '1.5', 'abc', String(MAX_DEPLOY_DELAY_SECONDS + 1)])(
    'rejects deployDelaySeconds %p',
    (deployDelaySeconds) => {
      expect(() => resolveCanarySettings({ deployDelaySeconds })).toThrow(/deployDelaySeconds/);
    }
  );

  test.each(['', 'has space', 'a'.repeat(65)])('rejects revision %p', (revision) => {
    expect(() => resolveCanarySettings({ revision })).toThrow(/revision/);
  });
});

describe('CanaryAppStack', () => {
  describe('healthy (defaults)', () => {
    const template = appTemplate();

    test('creates the canary with the failure mode and revision in its environment', () => {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: names.functionName,
        Runtime: 'python3.15',
        Environment: { Variables: { FAILURE_MODE: 'none', REVISION: 'v1' } },
      });
    });

    test('does not retry asynchronous invocations', () => {
      const canaryId = logicalIdOf(template, 'AWS::Lambda::Function', {
        FunctionName: names.functionName,
      });
      template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
        FunctionName: { Ref: canaryId },
        MaximumRetryAttempts: 0,
      });
    });

    test('invokes the canary every minute', () => {
      template.hasResourceProperties('AWS::Events::Rule', {
        Name: names.ruleName,
        ScheduleExpression: 'rate(1 minute)',
        State: 'ENABLED',
      });
    });

    test('gives each function its own log group with retention', () => {
      [names.functionName, names.delayFunctionName].forEach((name) => {
        template.hasResourceProperties('AWS::Logs::LogGroup', {
          LogGroupName: `/aws/lambda/${name}`,
          RetentionInDays: 7,
        });
      });
    });

    test('the delay function can outlive the longest delay', () => {
      template.hasResourceProperties('AWS::Lambda::Function', {
        FunctionName: names.delayFunctionName,
        Timeout: MAX_DEPLOY_DELAY_SECONDS + 60,
      });
    });

    test('the custom resource carries the delay, failure mode and revision', () => {
      const delayFnId = logicalIdOf(template, 'AWS::Lambda::Function', {
        FunctionName: names.delayFunctionName,
      });
      template.hasResourceProperties('Custom::DeploymentDelay', {
        ServiceToken: { 'Fn::GetAtt': [delayFnId, 'Arn'] },
        DelaySeconds: '0',
        FailureMode: 'none',
        Revision: 'v1',
      });
    });

    test('the custom resource waits for the canary and its schedule', () => {
      const canaryId = logicalIdOf(template, 'AWS::Lambda::Function', {
        FunctionName: names.functionName,
      });
      const ruleId = logicalIdOf(template, 'AWS::Events::Rule', { Name: names.ruleName });
      const [delay] = Object.values(template.findResources('Custom::DeploymentDelay')) as any[];
      expect(delay.DependsOn).toEqual(expect.arrayContaining([canaryId, ruleId]));
    });

    test('outputs what was deployed', () => {
      template.hasOutput('CanaryFunctionName', {});
      template.hasOutput('FailureMode', { Value: 'none' });
      template.hasOutput('DeployDelaySeconds', { Value: '0' });
      template.hasOutput('Revision', { Value: 'v1' });
    });

    test('creates no alarm (the triggers must exist before this stack is deployed)', () => {
      template.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    });
  });

  test('error mode only changes the environment variable', () => {
    const template = appTemplate({ failureMode: 'error' });
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: names.functionName,
      Environment: { Variables: { FAILURE_MODE: 'error' } },
    });
    template.hasResourceProperties('AWS::Events::Rule', { State: 'ENABLED' });
  });

  test('stop mode disables the schedule', () => {
    const template = appTemplate({ failureMode: 'stop' });
    template.hasResourceProperties('AWS::Events::Rule', { State: 'DISABLED' });
  });

  test('passes the delay to the custom resource', () => {
    const template = appTemplate({ deployDelaySeconds: 240, revision: 'r7' });
    template.hasResourceProperties('Custom::DeploymentDelay', {
      DelaySeconds: '240',
      Revision: 'r7',
    });
  });

  test('re-validates settings that bypass bin/', () => {
    expect(() => buildStage({ canary: { deployDelaySeconds: 601 } })).toThrow(/deployDelaySeconds/);
  });

  test('rejects a log retention CloudWatch Logs does not accept', () => {
    const base = testParams();
    expect(
      () =>
        new CanaryAppStack(new cdk.App(), 'Bad', {
          project: projectName,
          environment: envName,
          envParams: { ...base, logRetentionDays: 8 },
          canary: resolveCanarySettings(),
        })
    ).toThrow(/logRetentionDays/);
  });
});

describe('RollbackAlarmsStack', () => {
  const template = alarmsTemplate();

  test('Errors alarm: one failed minute is enough, missing data is not breaching', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: names.errorAlarmName,
      Namespace: 'AWS/Lambda',
      MetricName: 'Errors',
      Dimensions: [{ Name: 'FunctionName', Value: names.functionName }],
      Statistic: 'Sum',
      Period: 60,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 1,
      DatapointsToAlarm: 1,
      TreatMissingData: 'notBreaching',
    });
  });

  test('Heartbeat alarm: missing data is breaching (INSUFFICIENT_DATA never rolls back)', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: names.heartbeatAlarmName,
      MetricName: 'Invocations',
      Dimensions: [{ Name: 'FunctionName', Value: names.functionName }],
      Period: 60,
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
      TreatMissingData: 'breaching',
    });
  });

  test('has no alarm actions (only CloudFormation reads the state)', () => {
    Object.values(template.findResources('AWS::CloudWatch::Alarm')).forEach((alarm: any) => {
      expect(alarm.Properties.AlarmActions).toBeUndefined();
    });
  });

  test('outputs both ARNs, also space-separated for the CLI', () => {
    template.hasOutput('ErrorAlarmArn', {});
    template.hasOutput('HeartbeatAlarmArn', {});
    const output = template.findOutputs('RollbackTriggerAlarmArns').RollbackTriggerAlarmArns;
    expect(output.Value['Fn::Join'][0]).toBe(' ');
    expect(output.Value['Fn::Join'][1]).toHaveLength(2);
  });

  test.each([
    [{ errorEvaluationPeriods: 0 }, /errorEvaluationPeriods/],
    [{ heartbeatEvaluationPeriods: 2 }, /heartbeatEvaluationPeriods/],
    [{ heartbeatEvaluationPeriods: 3.5 }, /heartbeatEvaluationPeriods/],
  ])('rejects %p', (override, message) => {
    expect(() => validateAlarmParams({ ...testParams().alarms, ...override })).toThrow(message);
  });
});

describe('CdkDeployRollbackTriggersStage', () => {
  const stage = buildStage();

  test('the two stacks share no export and do not depend on each other', () => {
    expect(stage.appStack.dependencies).toEqual([]);
    expect(stage.alarmsStack.dependencies).toEqual([]);
    const appJson = JSON.stringify(Template.fromStack(stage.appStack).toJSON());
    expect(appJson).not.toContain('Fn::ImportValue');
  });

  test('construct ids can be selected separately with a glob', () => {
    expect(stage.alarmsStack.node.id).toMatch(/Alarms$/);
    expect(stage.appStack.node.id).toMatch(/CanaryApp$/);
  });

  test('stack names', () => {
    expect(stage.alarmsStack.stackName).toBe('test-test-rollback-triggers-alarms');
    expect(stage.appStack.stackName).toBe('test-test-rollback-triggers-canary-app');
  });

  test('every failure mode synthesizes', () => {
    FAILURE_MODES.forEach((failureMode) => {
      expect(() => appTemplate({ failureMode })).not.toThrow();
    });
  });
});
