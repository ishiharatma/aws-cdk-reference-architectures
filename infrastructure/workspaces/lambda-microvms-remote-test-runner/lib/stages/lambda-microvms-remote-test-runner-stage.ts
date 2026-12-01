import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { pascalCase } from 'change-case-commonjs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { LambdaMicrovmsRemoteTestRunnerStack } from 'lib/stacks/lambda-microvms-remote-test-runner-stack';

/** Properties for {@link LambdaMicrovmsRemoteTestRunnerStage}. */
export interface StageProps extends cdk.StageProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
  readonly terminationProtection: boolean;
  readonly params: EnvParams;
}

/** Deploys the remote test runner stack. */
export class LambdaMicrovmsRemoteTestRunnerStage extends cdk.Stage {
  /** Creates the stage and its single stack. */
  constructor(scope: Construct, id: string, props: StageProps) {
    super(scope, id, props);

    new LambdaMicrovmsRemoteTestRunnerStack(
      this,
      pascalCase(`${props.project}LambdaMicrovmsRemoteTestRunner`),
      {
        stackName: `${props.project}-${props.environment}-lambda-microvms-remote-test-runner`,
        description:
          'Lambda MicroVM image with the repository dependencies, for running workspace tests remotely',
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
