import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { Ec2SsmSessionManagerStack } from 'lib/stacks/ec2-ssm-session-manager-stack';
import { Ec2SsmSessionManagerParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: Ec2SsmSessionManagerParams) => Ec2SsmSessionManagerParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, sessionManager: override(base.sessionManager) };
}

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): Ec2SsmSessionManagerStack {
    return new Ec2SsmSessionManagerStack(app, `${projectName}-test-ec2-ssm-session-manager`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
