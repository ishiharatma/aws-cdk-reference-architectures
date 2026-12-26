import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { S3ReplicationLifecycleStage } from 'lib/stages/s3-replication-lifecycle-stage';
import { ReplicationDestinationStack } from 'lib/stacks/replication-destination-stack';
import { ReplicationSourceStack } from 'lib/stacks/replication-source-stack';
import { S3ReplicationLifecycleParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: S3ReplicationLifecycleParams) => S3ReplicationLifecycleParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, s3ReplicationLifecycle: override(base.s3ReplicationLifecycle) };
}

/** Both stacks of the stage. */
export interface BuiltStacks {
    readonly stage: S3ReplicationLifecycleStage;
    readonly source: ReplicationSourceStack;
    readonly destination: ReplicationDestinationStack;
}

/** Build the stage (both stacks) in a new app. */
export function buildStacks(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): BuiltStacks {
    const stage = new S3ReplicationLifecycleStage(app, 'S3ReplicationLifecycleTest', {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
        isAutoDeleteObject: true,
        terminationProtection: false,
    });
    return {
        stage,
        source: stage.node.findChild('Source') as ReplicationSourceStack,
        destination: stage.node.findChild('Destination') as ReplicationDestinationStack,
    };
}
