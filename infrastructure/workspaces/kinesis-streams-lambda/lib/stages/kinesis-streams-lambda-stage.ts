import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { KinesisStreamsLambdaStack } from 'lib/stacks/kinesis-streams-lambda-stack';

/** Props for {@link KinesisStreamsLambdaStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * Kinesis Data Streams -> Lambda stage: one stack.
 */
export class KinesisStreamsLambdaStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new KinesisStreamsLambdaStack(this, 'KinesisStreamsLambda', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-kinesis-streams-lambda`,
            description: 'Kinesis data stream consumed by Lambda with bisect, retry limits, an SQS on-failure destination and iterator age alarms',
        });
    }
}
