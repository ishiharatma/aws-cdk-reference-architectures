import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

/**
 * Management account: the service-linked role that CloudWatch needs before a delegated administrator can
 * create a centralization rule. CloudWatch does not create it in the management account in that case.
 */
export class OrganizationSetupStack extends cdk.Stack {
  /**
   * Creates the service-linked role.
   *
   * @param scope - parent construct
   * @param id - construct ID
   * @param props - stack properties
   */
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const role = new iam.CfnServiceLinkedRole(this, 'ObservabilityAdminRole', {
      awsServiceName: 'observabilityadmin.amazonaws.com',
    });
    // Shared with other CloudWatch features of the organization, so do not delete it with this stack
    role.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
  }
}
