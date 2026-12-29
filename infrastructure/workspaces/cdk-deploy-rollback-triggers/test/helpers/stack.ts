import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, RollbackAlarmParams, params } from 'parameters/environments';
import { CanarySettings, DEFAULT_CANARY_SETTINGS } from 'lib/canary-settings';
import { CdkDeployRollbackTriggersStage } from 'lib/stages/cdk-deploy-rollback-triggers-stage';
import '../parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'test';
export const envName: Environment = Environment.TEST;

/** Test-environment parameters. */
export function testParams(): EnvParams {
  const base = params[envName];
  if (!base) {
    throw new Error(`No parameters found for environment: ${envName}`);
  }
  return base;
}

/** The stage wired the same way as bin/, with optional overrides. */
export function buildStage(
  options: {
    app?: cdk.App;
    canary?: Partial<CanarySettings>;
    alarms?: Partial<RollbackAlarmParams>;
  } = {}
): CdkDeployRollbackTriggersStage {
  const base = testParams();
  return new CdkDeployRollbackTriggersStage(options.app ?? new cdk.App(), 'RollbackTriggersTest', {
    project: projectName,
    environment: envName,
    env: testEnv,
    terminationProtection: false,
    params: { ...base, alarms: { ...base.alarms, ...options.alarms } },
    canary: { ...DEFAULT_CANARY_SETTINGS, ...options.canary },
  });
}
