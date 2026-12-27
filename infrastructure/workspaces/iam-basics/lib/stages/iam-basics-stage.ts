import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import { IamBasicsStack } from "lib/stacks/iam-basics-stack";
import { pascalCase } from "change-case-commonjs";
import { Environment } from "@common/parameters/environments";

/** Props for the stage: project/environment names and deletion settings. */
export interface StageProps extends cdk.StageProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
  readonly terminationProtection: boolean;
}
/** Deployment unit that creates {@link IamBasicsStack} for one environment. */
export class IamBasicsStage extends cdk.Stage {
  /** Creates the stack of this stage from the given props. */
  constructor(scope: Construct, id: string, props: StageProps) {
    super(scope, id, props);

    new IamBasicsStack(this, `${pascalCase(props.project)}IamBasics`, {
      description: "IAM Basics Stack",
      project: props.project,
      environment: props.environment,
      env: props.env,
      terminationProtection: props.terminationProtection, // Enabling deletion protection
      isAutoDeleteObject: props.isAutoDeleteObject,
    });
  }
}
