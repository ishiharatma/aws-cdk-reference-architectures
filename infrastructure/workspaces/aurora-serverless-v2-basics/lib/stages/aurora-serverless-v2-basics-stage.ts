import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { AuroraServerlessV2BasicsStack } from 'lib/stacks/aurora-serverless-v2-basics-stack';

/** Props for {@link AuroraServerlessV2BasicsStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * Aurora Serverless v2 basics stage: one stack with the VPC, the cluster, the Data API sample function and the alarms.
 */
export class AuroraServerlessV2BasicsStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new AuroraServerlessV2BasicsStack(this, 'AuroraServerlessV2Basics', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-aurora-serverless-v2-basics`,
            description: 'Aurora PostgreSQL Serverless v2 (scale to zero) with the RDS Data API and capacity alarms',
        });
    }
}
