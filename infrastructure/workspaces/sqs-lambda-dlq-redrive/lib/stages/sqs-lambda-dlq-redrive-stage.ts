import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { SqsLambdaDlqRedriveStack } from 'lib/stacks/sqs-lambda-dlq-redrive-stack';

/** Props for {@link SqsLambdaDlqRedriveStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * SQS -> Lambda with DLQ and redrive stage: one stack.
 */
export class SqsLambdaDlqRedriveStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new SqsLambdaDlqRedriveStack(this, 'SqsLambdaDlqRedrive', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-sqs-lambda-dlq-redrive`,
            description: 'SQS standard queue consumed by Lambda with partial batch responses, a DLQ and redrive',
        });
    }
}
