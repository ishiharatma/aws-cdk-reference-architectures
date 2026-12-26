import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { SnsSqsFanoutFilterStack } from 'lib/stacks/sns-sqs-fanout-filter-stack';

/** Props for {@link SnsSqsFanoutFilterStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * SNS -> SQS fan-out with filter policies stage: one stack.
 */
export class SnsSqsFanoutFilterStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new SnsSqsFanoutFilterStack(this, 'SnsSqsFanoutFilter', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-sns-sqs-fanout-filter`,
            description: "SNS topic fanned out to three SQS queues with subscription filter policies, subscription and queue DLQs",
        });
    }
}
