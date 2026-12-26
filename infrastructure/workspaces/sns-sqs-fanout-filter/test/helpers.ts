import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { SnsSqsFanoutFilterStack } from 'lib/stacks/sns-sqs-fanout-filter-stack';
import { SnsSqsFanoutFilterParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/**
 * cdk.json feature flags. `new cdk.App()` in jest does not read cdk.json, and the flag
 * `@aws-cdk/aws-sns-subscriptions:restrictSqsDescryption` changes the queue key policy, so load them.
 */
export const cdkContext: Record<string, unknown> = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'cdk.json'), 'utf8'),
).context;

/** New app with the cdk.json feature flags. */
export const newApp = (): cdk.App => new cdk.App({ context: cdkContext });

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: SnsSqsFanoutFilterParams) => SnsSqsFanoutFilterParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, fanout: override(base.fanout) };
}

/** Test parameters with a FIFO topic and FIFO queues. */
export const fifoParams = (): EnvParams => testParams((p) => ({ ...p, topicType: 'FIFO' }));

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = newApp()): SnsSqsFanoutFilterStack {
    return new SnsSqsFanoutFilterStack(app, `${projectName}-test-sns-sqs-fanout-filter`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
