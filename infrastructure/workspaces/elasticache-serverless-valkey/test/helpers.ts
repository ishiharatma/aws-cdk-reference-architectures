import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { ElastiCacheServerlessValkeyStack } from 'lib/stacks/elasticache-serverless-valkey-stack';
import { ValkeyServerlessParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: Partial<ValkeyServerlessParams> = {}): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, valkey: { ...base.valkey, ...override } };
}

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): ElastiCacheServerlessValkeyStack {
    return new ElastiCacheServerlessValkeyStack(app, `${projectName}-test-elasticache-serverless-valkey`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
