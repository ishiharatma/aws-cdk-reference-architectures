import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { S3EventStepfunctionsBatchStack } from 'lib/stacks/s3-event-stepfunctions-batch-stack';
import { S3EventBatchParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };

/** Test parameters with optional overrides. */
export function testParams(override: Partial<S3EventBatchParams> = {}): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, s3EventBatch: { ...base.s3EventBatch, ...override } };
}

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): S3EventStepfunctionsBatchStack {
    return new S3EventStepfunctionsBatchStack(app, 'ExampleTestS3EventBatch', {
        project: 'example',
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
        isAutoDeleteObject: true,
    });
}
