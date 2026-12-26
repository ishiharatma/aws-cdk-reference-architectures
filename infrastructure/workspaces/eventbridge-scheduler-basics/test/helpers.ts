import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { EventBridgeSchedulerBasicsStack } from 'lib/stacks/eventbridge-scheduler-basics-stack';
import { SchedulerBasicsParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: SchedulerBasicsParams) => SchedulerBasicsParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, scheduler: override(base.scheduler) };
}

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): EventBridgeSchedulerBasicsStack {
    return new EventBridgeSchedulerBasicsStack(app, `${projectName}-test-scheduler-basics`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
