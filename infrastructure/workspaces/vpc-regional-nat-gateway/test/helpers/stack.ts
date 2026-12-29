import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, NetworkParams, RegionalNatParams, params } from 'parameters/environments';
import { VpcRegionalNatGatewayStack } from 'lib/stacks/vpc-regional-nat-gateway-stack';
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

/** The stack wired the same way as the stage, with optional parameter overrides. */
export function buildStack(
  options: {
    app?: cdk.App;
    nat?: Partial<RegionalNatParams>;
    network?: Partial<NetworkParams>;
  } = {}
): VpcRegionalNatGatewayStack {
  const base = testParams();
  return new VpcRegionalNatGatewayStack(options.app ?? new cdk.App(), 'VpcRegionalNat', {
    project: projectName,
    environment: envName,
    env: testEnv,
    envParams: {
      ...base,
      nat: { ...base.nat, ...options.nat },
      network: { ...base.network, ...options.network },
    },
  });
}
