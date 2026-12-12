import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { AptVerification, WSL_DISTRIBUTION } from 'lib/constructs/apt-verification';
import { AptVerificationParams } from 'lib/types';

/** Properties of {@link AptVerificationStack}. */
export interface AptVerificationStackProps extends cdk.StackProps {
  readonly namePrefix: string;
  readonly aptVerification: AptVerificationParams;
  readonly removalPolicy: cdk.RemovalPolicy;
}

/**
 * Optional EC2 verification environment for the apt mirror
 * (created only when `aptVerification.enabled` is true).
 */
export class AptVerificationStack extends cdk.Stack {
  public readonly verification: AptVerification;

  /**
   * Define the resources.
   *
   * @param scope - Parent construct
   * @param id - Construct ID
   * @param props - Construct properties
   */
  constructor(scope: Construct, id: string, props: AptVerificationStackProps) {
    super(scope, id, props);

    this.verification = new AptVerification(this, 'AptVerification', {
      namePrefix: props.namePrefix,
      params: props.aptVerification,
      removalPolicy: props.removalPolicy,
    });
    const v = this.verification;

    new cdk.CfnOutput(this, 'S3GatewayEndpointId', { value: v.s3GatewayEndpoint.vpcEndpointId });
    new cdk.CfnOutput(this, 'EgressEnabled', {
      value: String(props.aptVerification.egressEnabled),
      description: 'Default route from the private subnet to the NAT instance',
    });
    new cdk.CfnOutput(this, 'NatInstanceId', { value: v.natInstance.instanceId });
    new cdk.CfnOutput(this, 'WindowsInstanceId', { value: v.windowsInstance.ref });
    new cdk.CfnOutput(this, 'UbuntuInstanceId', { value: v.linuxInstance.instanceId });
    new cdk.CfnOutput(this, 'WslDistribution', { value: WSL_DISTRIBUTION });
    new cdk.CfnOutput(this, 'WslSetupDocument', { value: v.wslSetupDocument.ref });
    new cdk.CfnOutput(this, 'WslVerifyDocument', { value: v.wslVerifyDocument.ref });
    new cdk.CfnOutput(this, 'UbuntuVerifyDocument', { value: v.ubuntuVerifyDocument.ref });
  }
}
