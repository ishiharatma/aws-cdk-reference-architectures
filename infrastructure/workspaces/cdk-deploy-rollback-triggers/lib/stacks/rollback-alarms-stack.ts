import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams, RollbackAlarmParams } from 'parameters/environments';
import { canaryNames } from 'lib/canary-settings';

/** Properties for {@link RollbackAlarmsStack}. */
export interface RollbackAlarmsStackProps extends cdk.StackProps {
  readonly project: string;
  readonly environment: Environment;
  readonly envParams: EnvParams;
}

/** `cdk deploy --rollback-trigger-alarm-arns` accepts at most this many alarms. */
export const MAX_ROLLBACK_TRIGGERS = 5;

/** Reject alarm settings that would make the test unreliable. */
export function validateAlarmParams(alarms: RollbackAlarmParams): void {
  if (!Number.isInteger(alarms.errorEvaluationPeriods) || alarms.errorEvaluationPeriods < 1) {
    throw new Error(
      `alarms.errorEvaluationPeriods must be a whole number of at least 1, got ${alarms.errorEvaluationPeriods}.`
    );
  }
  // The schedule fires once a minute, but an invocation can land in the next 1-minute period.
  // With missing data treated as breaching, fewer than 3 periods turns ALARM on that jitter alone.
  if (
    !Number.isInteger(alarms.heartbeatEvaluationPeriods) ||
    alarms.heartbeatEvaluationPeriods < 3
  ) {
    throw new Error(
      `alarms.heartbeatEvaluationPeriods must be a whole number of at least 3, got ${alarms.heartbeatEvaluationPeriods}.`
    );
  }
}

/**
 * The alarms that are passed to `cdk deploy` as rollback triggers.
 *
 * Kept out of {@link CanaryAppStack} because CloudFormation fails the whole stack operation when a
 * trigger alarm is missing, so they have to exist before the canary stack is created or updated.
 * They refer to the canary by its physical name, so the two stacks share no export and can be
 * deployed (and rolled back) independently.
 */
export class RollbackAlarmsStack extends cdk.Stack {
  public readonly errorAlarm: cloudwatch.IAlarm;
  public readonly heartbeatAlarm: cloudwatch.IAlarm;

  /** Creates the Errors and Heartbeat alarms on the canary function. */
  constructor(scope: Construct, id: string, props: RollbackAlarmsStackProps) {
    super(scope, id, props);
    const a = props.envParams.alarms;
    validateAlarmParams(a);
    const names = canaryNames(props.project, props.environment);

    const metric = (metricName: string): cloudwatch.Metric =>
      new cloudwatch.Metric({
        namespace: 'AWS/Lambda',
        metricName,
        dimensionsMap: { FunctionName: names.functionName },
        statistic: cloudwatch.Stats.SUM,
        period: cdk.Duration.minutes(1),
      });

    // Fast detection of a broken release. A minute with no invocation is not an error, so missing
    // data is NOT breaching here; the Heartbeat alarm covers "nothing runs".
    this.errorAlarm = new cloudwatch.Alarm(this, 'ErrorAlarm', {
      alarmName: names.errorAlarmName,
      alarmDescription: 'Rollback trigger: the canary failed at least once in a minute',
      metric: metric('Errors'),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: a.errorEvaluationPeriods,
      datapointsToAlarm: a.errorEvaluationPeriods,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // CloudFormation rolls back on ALARM only, never on INSUFFICIENT_DATA. An alarm that should fire
    // when the metric disappears must therefore treat missing data as breaching.
    this.heartbeatAlarm = new cloudwatch.Alarm(this, 'HeartbeatAlarm', {
      alarmName: names.heartbeatAlarmName,
      alarmDescription: 'Rollback trigger: the canary has not been invoked for several minutes',
      metric: metric('Invocations'),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: a.heartbeatEvaluationPeriods,
      datapointsToAlarm: a.heartbeatEvaluationPeriods,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });

    const alarmArns = [this.errorAlarm.alarmArn, this.heartbeatAlarm.alarmArn];
    if (alarmArns.length > MAX_ROLLBACK_TRIGGERS) {
      throw new Error(`cdk deploy accepts at most ${MAX_ROLLBACK_TRIGGERS} rollback triggers.`);
    }

    // ----- Outputs ---------------------------------------------------------------------
    new cdk.CfnOutput(this, 'ErrorAlarmArn', { value: this.errorAlarm.alarmArn });
    new cdk.CfnOutput(this, 'HeartbeatAlarmArn', { value: this.heartbeatAlarm.alarmArn });
    new cdk.CfnOutput(this, 'RollbackTriggerAlarmArns', {
      value: cdk.Fn.join(' ', alarmArns),
      description: 'Space-separated, for: cdk deploy <stack> --rollback-trigger-alarm-arns <these>',
    });
  }
}
