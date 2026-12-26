import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { ElastiCacheServerlessValkeyStack } from 'lib/stacks/elasticache-serverless-valkey-stack';

/** Props for {@link ElastiCacheServerlessValkeyStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * ElastiCache Serverless for Valkey stage: one stack with the VPC, the cache, the IAM-authenticated user,
 * the sample consumer function and the alarms.
 */
export class ElastiCacheServerlessValkeyStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new ElastiCacheServerlessValkeyStack(this, 'ElastiCacheServerlessValkey', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-elasticache-serverless-valkey`,
            description: 'ElastiCache Serverless for Valkey with a CMK, usage limits, IAM authentication and limit alarms',
        });
    }
}
