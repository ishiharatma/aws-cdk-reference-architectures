import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import { VpcCDKDefaultStack } from "lib/stacks/vpc-cdkdefault-stack";
import { VpcBasicsStack } from "lib/stacks/vpc-basics-stack";
import { pascalCase } from "change-case-commonjs";
import { Environment } from "@common/parameters/environments";

/** Props for the stage: project/environment names and deletion settings. */
export interface StageProps extends cdk.StageProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
  readonly terminationProtection: boolean;
}
/** Deployment unit that creates {@link VpcCDKDefaultStack}, {@link VpcBasicsStack} for one environment. */
export class VpcBasicsStage extends cdk.Stage {
  /** Creates the stacks of this stage from the given props. */
  constructor(scope: Construct, id: string, props: StageProps) {
    super(scope, id, props);

    new VpcCDKDefaultStack(this, `${pascalCase(props.project)}VpcCDKDefault`, {
      description: "VPC CDK Default Stack",
      project: props.project,
      environment: props.environment,
      env: props.env,
      terminationProtection: props.terminationProtection, // Enabling deletion protection
      isAutoDeleteObject: props.isAutoDeleteObject,
    });

    new VpcBasicsStack(this, `${pascalCase(props.project)}VpcBasics`, {
      description: "VPC Basic Stack",
      project: props.project,
      environment: props.environment,
      env: props.env,
      terminationProtection: props.terminationProtection, // Enabling deletion protection
      isAutoDeleteObject: props.isAutoDeleteObject,
    });
  }
}
