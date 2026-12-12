import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { AptMirror } from 'lib/constructs/apt-mirror';
import { AptMirrorParams } from 'lib/types';

/** Properties of {@link AptMirrorStack}. */
export interface AptMirrorStackProps extends cdk.StackProps {
  readonly namePrefix: string;
  readonly aptMirror: AptMirrorParams;
  /** IDs of the S3 gateway endpoints allowed to read the repository. */
  readonly s3GatewayEndpointIds: string[];
  readonly removalPolicy: cdk.RemovalPolicy;
  readonly autoDeleteObjects: boolean;
}

/**
 * Optional apt mirror for Ubuntu on WSL (created only when `aptMirror.enabled` is true).
 */
export class AptMirrorStack extends cdk.Stack {
  public readonly mirror: AptMirror;

  /**
   * Define the resources.
   *
   * @param scope - Parent construct
   * @param id - Construct ID
   * @param props - Construct properties
   */
  constructor(scope: Construct, id: string, props: AptMirrorStackProps) {
    super(scope, id, props);

    this.mirror = new AptMirror(this, 'AptMirror', {
      namePrefix: props.namePrefix,
      params: props.aptMirror,
      s3GatewayEndpointIds: props.s3GatewayEndpointIds,
      removalPolicy: props.removalPolicy,
      autoDeleteObjects: props.autoDeleteObjects,
    });
    const { mirror } = this;
    const subnetId = mirror.syncSubnetId;

    new cdk.CfnOutput(this, 'RepositoryBucketName', { value: mirror.bucket.bucketName });
    new cdk.CfnOutput(this, 'RepositoryUrl', {
      value: mirror.repositoryUrl,
      description: 'URIs: value of the apt source on Ubuntu (WSL)',
    });
    new cdk.CfnOutput(this, 'SigningKeyUrl', {
      value: `${mirror.repositoryUrl}/internal-repo.gpg`,
      description: 'Public key for Signed-By (available after the first sync)',
    });
    new cdk.CfnOutput(this, 'LogBucketName', { value: mirror.logBucket.bucketName });
    new cdk.CfnOutput(this, 'SyncLaunchTemplateId', {
      value: mirror.launchTemplateId,
    });
    new cdk.CfnOutput(this, 'SyncSubnetId', { value: subnetId });
    new cdk.CfnOutput(this, 'ManualSyncCommand', {
      value: cdk.Fn.join('', [
        'aws ec2 run-instances --launch-template LaunchTemplateId=',
        mirror.launchTemplateId,
        ",Version='$Latest' --subnet-id ",
        subnetId,
      ]),
    });
  }
}
