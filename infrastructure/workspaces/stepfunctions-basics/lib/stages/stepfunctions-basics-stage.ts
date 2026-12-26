import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { StepFunctionsBasicsStack } from 'lib/stacks/stepfunctions-basics-stack';

/** Props for {@link StepFunctionsBasicsStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * Step Functions basics stage: one stack with the order-flow state machine.
 */
export class StepFunctionsBasicsStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new StepFunctionsBasicsStack(this, 'StepFunctionsBasics', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-stepfunctions-basics`,
            description: 'Step Functions Standard workflow basics: order flow with Choice, Parallel, Map, SDK integrations, Retry/Catch and Wait',
        });
    }
}
