import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { AuroraServerlessV2BasicsStack } from 'lib/stacks/aurora-serverless-v2-basics-stack';
import { AuroraServerlessParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: Partial<AuroraServerlessParams> = {}): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, aurora: { ...base.aurora, ...override } };
}

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): AuroraServerlessV2BasicsStack {
    return new AuroraServerlessV2BasicsStack(app, `${projectName}-test-aurora-serverless-v2-basics`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
