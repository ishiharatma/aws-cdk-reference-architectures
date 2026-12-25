import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { DrKeyStack } from 'lib/stacks/dr-key-stack';
import { PrimaryStack } from 'lib/stacks/primary-stack';

/** Props for {@link RdsAutomatedBackupReplicationStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly isAutoDeleteObject: boolean;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * Two stacks: the replication key in the DR Region first, then the database and its monitoring in the
 * primary Region. The key ARN crosses Regions with `crossRegionReferences` (CDK writes it to SSM in the
 * DR Region and reads it with a custom resource in the primary Region).
 */
export class RdsAutomatedBackupReplicationStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        const p = props.params.rdsBackupReplication;

        const drKeyStack = new DrKeyStack(this, 'DrKey', {
            project: props.project,
            environment: props.environment,
            env: { account: props.env?.account, region: p.destinationRegion },
            crossRegionReferences: true,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-rds-backup-replication-dr-key`,
            description: 'Stack 1 (DR Region): KMS key for the replicated RDS automated backups',
        });

        const primaryStack = new PrimaryStack(this, 'Primary', {
            project: props.project,
            environment: props.environment,
            params: p,
            replicationKey: drKeyStack.replicationKey,
            env: props.env,
            crossRegionReferences: true,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-rds-backup-replication-primary`,
            description: 'Stack 2 (primary Region): sample RDS instance with automated backup replication and its monitoring',
        });
        primaryStack.addStackDependency(drKeyStack);
    }
}
