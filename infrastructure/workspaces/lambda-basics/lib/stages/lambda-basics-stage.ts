import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { LambdaBasicsStack } from 'lib/stacks/lambda-basics-stack';

/** Props for {@link LambdaBasicsStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * Lambda basics stage: one stack with the function, its alias, URL, failure queue and alarms.
 */
export class LambdaBasicsStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new LambdaBasicsStack(this, 'LambdaBasics', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-lambda-basics`,
            description: 'The first Lambda function done right: log group, alias, IAM Function URL, async failure queue, alarms',
        });
    }
}
