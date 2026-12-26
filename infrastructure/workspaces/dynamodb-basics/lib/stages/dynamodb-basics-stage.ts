import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { DynamoDbBasicsStack } from 'lib/stacks/dynamodb-basics-stack';

/** Props for {@link DynamoDbBasicsStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * DynamoDB basics stage: one stack with the table and the sample function.
 */
export class DynamoDbBasicsStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new DynamoDbBasicsStack(this, 'DynamoDbBasics', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-dynamodb-basics`,
            description: 'DynamoDB basics: single-table orders table (TableV2) and a sample Lambda function',
        });
    }
}
