import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { CloudWatchBasicsStack } from 'lib/stacks/cloudwatch-alarms-dashboard-basics-stack';
import { CloudWatchBasicsParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: CloudWatchBasicsParams) => CloudWatchBasicsParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, cloudWatchBasics: override(base.cloudWatchBasics) };
}

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): CloudWatchBasicsStack {
    return new CloudWatchBasicsStack(app, `${projectName}-test-cloudwatch-alarms-dashboard-basics`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
