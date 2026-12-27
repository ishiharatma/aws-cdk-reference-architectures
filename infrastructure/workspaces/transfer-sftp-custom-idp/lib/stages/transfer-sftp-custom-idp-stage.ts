import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import { pascalCase } from "change-case-commonjs";
import { Environment } from "@common/parameters/environments";
import { EnvParams } from "parameters/environments";
import { TransferSftpCustomIdpStack } from 'lib/stacks/transfer-sftp-custom-idp-stack';

/** Properties for the Transfer Family SFTP custom IdP stage. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly isAutoDeleteObject: boolean;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/** Transfer Family SFTP custom IdP stage: holds the single SFTP stack. */
export class TransferSftpCustomIdpStage extends cdk.Stage {
  /** Creates the SFTP stack. */
  constructor(scope: Construct, id: string, props: StageProps) {
    super(scope, id, props);

    new TransferSftpCustomIdpStack(this, pascalCase(`${props.project}TransferSftpCustomIdp`), {
      project: props.project,
      description: `${pascalCase(props.project)} TransferSftpCustomIdp Stack for ${props.environment}`,
      environment: props.environment,
      envParams: props.params,
      env: props.env,
      terminationProtection: props.terminationProtection, // Enabling deletion protection
      isAutoDeleteObject: props.isAutoDeleteObject,
    });

  }
}
