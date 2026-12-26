import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { SqsLambdaDlqRedriveStack } from 'lib/stacks/sqs-lambda-dlq-redrive-stack';
import { SqsLambdaDlqRedriveParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: SqsLambdaDlqRedriveParams) => SqsLambdaDlqRedriveParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, dlqRedrive: override(base.dlqRedrive) };
}

/** Test parameters with the KMS customer managed key for the queues. */
export const kmsParams = (): EnvParams => testParams((p) => ({ ...p, queue: { ...p.queue, encryption: 'KMS' } }));

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): SqsLambdaDlqRedriveStack {
    return new SqsLambdaDlqRedriveStack(app, `${projectName}-test-sqs-lambda-dlq-redrive`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
