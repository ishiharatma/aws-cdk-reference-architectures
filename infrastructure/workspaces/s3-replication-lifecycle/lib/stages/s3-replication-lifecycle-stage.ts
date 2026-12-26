import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { ReplicationDestinationStack } from 'lib/stacks/replication-destination-stack';
import { ReplicationSourceStack } from 'lib/stacks/replication-source-stack';

/** Props for {@link S3ReplicationLifecycleStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly isAutoDeleteObject: boolean;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/** Physical names shared by the two stacks. */
export interface ReplicationNames {
    readonly sourceBucketName: string;
    readonly destinationBucketName: string;
    readonly replicaKeyAlias: string;
}

/**
 * Deterministic names shared by both stacks. `Aws.ACCOUNT_ID` resolves to `AWS::AccountId` in each stack,
 * which is the same account, so the names match without any cross-stack export.
 */
export function replicationNames(project: string, environment: string, sourceRegion: string, destinationRegion: string): ReplicationNames {
    const prefix = `${project}-${environment}`;
    return {
        sourceBucketName: `${prefix}-s3repl-src-${cdk.Aws.ACCOUNT_ID}-${sourceRegion}`,
        destinationBucketName: `${prefix}-s3repl-dst-${cdk.Aws.ACCOUNT_ID}-${destinationRegion}`,
        replicaKeyAlias: `alias/${prefix}-s3-replica`,
    };
}

/**
 * S3 replication + lifecycle stage: destination stack (DR region) first, then the source stack.
 */
export class S3ReplicationLifecycleStage extends cdk.Stage {
    /** Creates both stacks. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        const p = props.params.s3ReplicationLifecycle;
        const sourceRegion = props.env?.region ?? props.params.region ?? 'ap-northeast-1';
        const names = replicationNames(props.project, props.environment, sourceRegion, p.destinationRegion);

        const destination = new ReplicationDestinationStack(this, 'Destination', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            isAutoDeleteObject: props.isAutoDeleteObject,
            bucketName: names.destinationBucketName,
            replicaKeyAlias: names.replicaKeyAlias,
            env: { account: props.env?.account, region: p.destinationRegion },
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-s3-replication-destination`,
            description: 'S3 replication destination: versioned SSE-KMS replica bucket in the DR region',
        });

        const source = new ReplicationSourceStack(this, 'Source', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            isAutoDeleteObject: props.isAutoDeleteObject,
            bucketName: names.sourceBucketName,
            destinationBucketName: names.destinationBucketName,
            replicaKeyAlias: names.replicaKeyAlias,
            env: { account: props.env?.account, region: sourceRegion },
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-s3-replication-source`,
            description: 'S3 replication source: versioned SSE-KMS bucket with CRR (RTC), lifecycle rules and replication alarms',
        });
        // The replication configuration is validated against the destination bucket at deploy time.
        source.addStackDependency(destination);
    }
}
