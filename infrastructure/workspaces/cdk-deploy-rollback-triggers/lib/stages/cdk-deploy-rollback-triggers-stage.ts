import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { pascalCase } from 'change-case-commonjs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { CanarySettings } from 'lib/canary-settings';
import { RollbackAlarmsStack } from 'lib/stacks/rollback-alarms-stack';
import { CanaryAppStack } from 'lib/stacks/canary-app-stack';

/** Properties for {@link CdkDeployRollbackTriggersStage}. */
export interface StageProps extends cdk.StageProps {
  readonly project: string;
  readonly environment: Environment;
  readonly terminationProtection: boolean;
  readonly params: EnvParams;
  readonly canary: CanarySettings;
}

/**
 * Two stacks: the alarms (deployed without rollback triggers) and the canary (deployed with them).
 *
 * Construct ids end in `Alarms` and `CanaryApp`, so each can be selected on its own with
 * `cdk deploy '**\/*Alarms'` / `cdk deploy '**\/*CanaryApp'`. The rollback-trigger options apply to
 * every stack a command selects.
 */
export class CdkDeployRollbackTriggersStage extends cdk.Stage {
  public readonly alarmsStack: RollbackAlarmsStack;
  public readonly appStack: CanaryAppStack;

  /** Creates the alarms stack and the canary stack. */
  constructor(scope: Construct, id: string, props: StageProps) {
    super(scope, id, props);
    const stackPrefix = `${props.project}-${props.environment}-rollback-triggers`;

    this.alarmsStack = new RollbackAlarmsStack(this, pascalCase(`${props.project}Alarms`), {
      stackName: `${stackPrefix}-alarms`,
      description: 'CloudWatch alarms used as cdk deploy rollback triggers',
      project: props.project,
      environment: props.environment,
      envParams: props.params,
      env: props.env,
      terminationProtection: props.terminationProtection,
    });

    this.appStack = new CanaryAppStack(this, pascalCase(`${props.project}CanaryApp`), {
      stackName: `${stackPrefix}-canary-app`,
      description: 'Canary Lambda deployed with cdk deploy --rollback-trigger-alarm-arns',
      project: props.project,
      environment: props.environment,
      envParams: props.params,
      canary: props.canary,
      env: props.env,
      terminationProtection: props.terminationProtection,
    });
  }
}
