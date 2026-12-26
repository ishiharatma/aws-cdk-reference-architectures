import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { EfsLambdaSharedStorageStack } from 'lib/stacks/efs-lambda-shared-storage-stack';

/** Props for {@link EfsLambdaSharedStorageStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * EFS shared storage stage: one stack with the VPC, the file system and the Lambda consumer.
 */
export class EfsLambdaSharedStorageStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new EfsLambdaSharedStorageStack(this, 'EfsLambdaSharedStorage', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-efs-lambda-shared-storage`,
            description: 'Encrypted Amazon EFS file system shared through an access point by a Lambda function in isolated subnets',
        });
    }
}
