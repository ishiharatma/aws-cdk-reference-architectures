import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Environment } from "@common/parameters/environments";

/** Props for {@link VpcCDKDefaultStack}: project/environment names and deletion settings. */
export interface StackProps extends cdk.StackProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
}

/** A VPC created with every CDK default, to compare with {@link VpcBasicsStack}. */
export class VpcCDKDefaultStack extends cdk.Stack {
  public readonly vpc: ec2.IVpc;

  /** Creates the default VPC. */
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    // Create a VPC with default settings
    this.vpc = new ec2.Vpc(this, "CDKDefault", {});

  }
}
