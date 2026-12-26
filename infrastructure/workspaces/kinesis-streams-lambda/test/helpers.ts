import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { KinesisStreamsLambdaStack } from 'lib/stacks/kinesis-streams-lambda-stack';
import { KinesisStreamsLambdaParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: KinesisStreamsLambdaParams) => KinesisStreamsLambdaParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, kinesis: override(base.kinesis) };
}

/** Provisioned capacity with 2 shards, a customer managed key and a 60-second tumbling window. */
export const provisionedParams = (): EnvParams =>
    testParams((p) => ({
        ...p,
        stream: { ...p.stream, encryption: 'KMS', capacityMode: 'PROVISIONED', shardCount: 2 },
        consumer: { ...p.consumer, tumblingWindowSeconds: 60 },
    }));

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): KinesisStreamsLambdaStack {
    return new KinesisStreamsLambdaStack(app, `${projectName}-test-kinesis-streams-lambda`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
