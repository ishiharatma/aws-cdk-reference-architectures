import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { pascalCase } from 'change-case-commonjs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { LambdaDurableFunctionsMicrovmsStack } from 'lib/stacks/lambda-durable-functions-microvms-stack';

/** Properties for {@link LambdaDurableFunctionsMicrovmsStage}. */
export interface StageProps extends cdk.StageProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
  readonly terminationProtection: boolean;
  readonly params: EnvParams;
}

/** Deploys the sandbox job stack. */
export class LambdaDurableFunctionsMicrovmsStage extends cdk.Stage {
  /** Creates the stage and its single stack. */
  constructor(scope: Construct, id: string, props: StageProps) {
    super(scope, id, props);

    new LambdaDurableFunctionsMicrovmsStack(
      this,
      pascalCase(`${props.project}LambdaDurableFunctionsMicrovms`),
      {
        stackName: `${props.project}-${props.environment}-lambda-durable-functions-microvms`,
        description:
          'Lambda durable functions orchestrating a Lambda MicroVM sandbox: plan -> approval (MicroVM suspended) -> apply',
        project: props.project,
        environment: props.environment,
        env: props.env,
        terminationProtection: props.terminationProtection,
        isAutoDeleteObject: props.isAutoDeleteObject,
        params: props.params,
      }
    );
  }
}
