import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { DynamoDbBasicsStack } from 'lib/stacks/dynamodb-basics-stack';
import { DynamoDbBasicsParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: Partial<DynamoDbBasicsParams> = {}): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, dynamodb: { ...base.dynamodb, ...override } };
}

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): DynamoDbBasicsStack {
    return new DynamoDbBasicsStack(app, `${projectName}-test-dynamodb-basics`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
