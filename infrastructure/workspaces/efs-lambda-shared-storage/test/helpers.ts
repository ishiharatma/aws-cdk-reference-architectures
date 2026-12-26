import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { EfsLambdaSharedStorageStack } from 'lib/stacks/efs-lambda-shared-storage-stack';
import { EfsSharedStorageParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: EfsSharedStorageParams) => EfsSharedStorageParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, sharedStorage: override(base.sharedStorage) };
}

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): EfsLambdaSharedStorageStack {
    return new EfsLambdaSharedStorageStack(app, `${projectName}-test-efs-lambda-shared-storage`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
