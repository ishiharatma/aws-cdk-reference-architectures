import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { pascalCase } from 'change-case-commonjs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { VpcRegionalNatGatewayStack } from 'lib/stacks/vpc-regional-nat-gateway-stack';

/** Properties for {@link VpcRegionalNatGatewayStage}. */
export interface StageProps extends cdk.StageProps {
  readonly project: string;
  readonly environment: Environment;
  readonly terminationProtection: boolean;
  readonly params: EnvParams;
}

/** Single stack: VPC with private subnets and one Regional NAT Gateway. */
export class VpcRegionalNatGatewayStage extends cdk.Stage {
  /** Creates the single stack of this pattern. */
  constructor(scope: Construct, id: string, props: StageProps) {
    super(scope, id, props);

    new VpcRegionalNatGatewayStack(this, pascalCase(`${props.project}VpcRegionalNat`), {
      stackName: `${props.project}-${props.environment}-vpc-regional-nat`,
      description: 'VPC with private subnets only and a Regional NAT Gateway',
      project: props.project,
      environment: props.environment,
      envParams: props.params,
      env: props.env,
      terminationProtection: props.terminationProtection,
    });
  }
}
