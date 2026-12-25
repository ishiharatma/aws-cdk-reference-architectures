import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { S3EventStepfunctionsBatchStack } from 'lib/stacks/s3-event-stepfunctions-batch-stack';

/** Props for {@link S3EventStepfunctionsBatchStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly isAutoDeleteObject: boolean;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/** S3-triggered batch stage: one stack. */
export class S3EventStepfunctionsBatchStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new S3EventStepfunctionsBatchStack(this, 'S3EventStepfunctionsBatch', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            isAutoDeleteObject: props.isAutoDeleteObject,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-s3-event-stepfunctions-batch`,
            description: 'A file arriving in S3 starts a batch on a resident server through EventBridge, Step Functions and Run Command',
        });
    }
}
