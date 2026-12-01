import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { LambdaMicrovmsRemoteTestRunnerStack } from 'lib/stacks/lambda-microvms-remote-test-runner-stack';
import { EnvParams, params } from 'parameters/environments';
import '../parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'test';
export const envName: Environment = Environment.TEST;

/**
 * Build the stack for tests. The image asset is assembled by local bundling (a file copy), so no
 * Docker is needed.
 */
export function buildStack(
  app?: cdk.App,
  overrides: Partial<EnvParams> = {}
): LambdaMicrovmsRemoteTestRunnerStack {
  const base = params[envName];
  if (!base) {
    throw new Error(`No parameters found for environment: ${envName}`);
  }
  const envParams: EnvParams = { ...base, ...overrides };
  const scope = app ?? new cdk.App();
  return new LambdaMicrovmsRemoteTestRunnerStack(scope, 'LambdaMicrovmsRemoteTestRunner', {
    project: projectName,
    environment: envName,
    isAutoDeleteObject: true,
    env: testEnv,
    params: envParams,
  });
}
