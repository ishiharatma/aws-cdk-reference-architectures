import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { RdsAutomatedBackupReplicationStage } from 'lib/stages/rds-automated-backup-replication-stage';
import { DrKeyStack } from 'lib/stacks/dr-key-stack';
import { PrimaryStack } from 'lib/stacks/primary-stack';
import '../parameters';

export const projectName = 'example';
export const envName: Environment = Environment.TEST;

/** Test parameters registered by test/parameters. */
export function testParams(): EnvParams {
    const envParams = params[envName];
    if (!envParams) {
        throw new Error(`No parameters found for environment: ${envName}`);
    }
    return envParams;
}

/** Builds the stage with the test parameters, optionally overriding the pattern parameters. */
export function buildStage(
    overrides: Partial<EnvParams['rdsBackupReplication']> = {},
): { app: cdk.App; drKeyStack: DrKeyStack; primaryStack: PrimaryStack } {
    const base = testParams();
    const app = new cdk.App();
    const stage = new RdsAutomatedBackupReplicationStage(app, 'ExampleTestRdsBackupReplication', {
        project: projectName,
        environment: envName,
        env: { account: '123456789012', region: 'ap-northeast-1' },
        terminationProtection: false,
        isAutoDeleteObject: true,
        params: { ...base, rdsBackupReplication: { ...base.rdsBackupReplication, ...overrides } },
    });
    return {
        app,
        drKeyStack: stage.node.findChild('DrKey') as DrKeyStack,
        primaryStack: stage.node.findChild('Primary') as PrimaryStack,
    };
}
