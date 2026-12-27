import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { ClaudeManagedAgentsLambdaMicrovmsStack } from 'lib/stacks/claude-managed-agents-lambda-microvms-stack';

/** Properties for {@link ClaudeManagedAgentsLambdaMicrovmsStage}. */
export interface StageProps extends cdk.StageProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
  readonly terminationProtection: boolean;
  readonly params: EnvParams;
}

/** Stage that deploys the Claude Managed Agents MicroVM sandbox stack (plus an L2-connector variant in firewall egress mode). */
export class ClaudeManagedAgentsLambdaMicrovmsStage extends cdk.Stage {
  /** Creates the sandbox stack, and in firewall egress mode a second copy built with the NetworkConnector L2. */
  constructor(scope: Construct, id: string, props: StageProps) {
    super(scope, id, props);

    new ClaudeManagedAgentsLambdaMicrovmsStack(this, 'Main', {
      project: props.project,
      environment: props.environment,
      envParams: props.params,
      env: props.env,
      stackName: `${props.project}-${props.environment}-claude-managed-agents`,
      description: `Claude Managed Agents self-hosted sandboxes on Lambda MicroVMs (${props.environment})`,
      terminationProtection: props.terminationProtection,
      isAutoDeleteObject: props.isAutoDeleteObject,
    });

    // Only the firewall egress mode defines its own network connector; the internet mode uses an
    // AWS-managed connector ARN, so an L2 variant would be an identical copy of the stack.
    if (props.params.network?.egressMode === 'firewall') {
      new ClaudeManagedAgentsLambdaMicrovmsStack(this, 'MainL2', {
        project: props.project,
        environment: props.environment,
        envParams: props.params,
        env: props.env,
        stackName: `${props.project}-${props.environment}-claude-managed-agents-l2`,
        description: `Claude Managed Agents on Lambda MicroVMs, egress connector built with the NetworkConnector L2 (${props.environment})`,
        terminationProtection: props.terminationProtection,
        isAutoDeleteObject: props.isAutoDeleteObject,
        networkConnectorImpl: 'l2',
      });
    }
  }
}
