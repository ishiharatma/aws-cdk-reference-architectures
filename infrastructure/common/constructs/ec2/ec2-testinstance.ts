import { Construct } from 'constructs';
import * as cdk from 'aws-cdk-lib';
import {
    aws_ec2 as ec2,
    aws_events as events,
    aws_iam as iam
} from 'aws-cdk-lib';
import { Environment } from '../../parameters/environments';
import { C_RESOURCE } from '../../constants';

/**
 * Properties for TestEC2Instance
 */
export interface TestEC2InstanceProps {
  readonly project: string;
  readonly environment: Environment;
  readonly vpc: ec2.IVpc;
  readonly additionalSecurityGroups?: ec2.ISecurityGroup[];
  /**
   * The subnet type where the EC2 instance will be launched.
   * Ignored when {@link targetSubnetGroupName} is also provided.
   * @default ec2.SubnetType.PRIVATE_WITH_EGRESS
   */
  readonly targetSubnetType?: ec2.SubnetType;
  /**
   * The specific subnet group name to launch the EC2 instance in, e.g. `'Private'`.
   * Takes precedence over {@link targetSubnetType} - needed when a VPC has more than one
   * subnet group of the same `SubnetType` (e.g. a workload group and a Resolver-endpoint
   * group both declared `PRIVATE_ISOLATED`) and `subnetType` alone would be ambiguous.
   * @default - selected via targetSubnetType instead
   */
  readonly targetSubnetGroupName?: string;
  /**
   * The instance type for the EC2 instance.
   * @default ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.NANO)
   */
  readonly instanceType?: ec2.InstanceType;
  /**
   * Additional user data commands to execute on instance launch.
   * These commands will be appended to the default user data.
   * @default - No additional commands
   */
  readonly additionalUserData?: string[];
  /**
   * Whether a change to the (rendered) user data should force the instance to be
   * replaced instead of updated in place.
   *
   * A running EBS-backed instance does not re-run its user data script when the
   * `UserData` attribute is changed, so an in-place update leaves the change
   * unapplied. This is especially relevant when deploying via `cdkd` (SDK / Cloud
   * Control API): a `UserData` change is either rejected (`createOnlyProperties`)
   * or silently dropped while the deploy still reports success. Enabling this mixes
   * a hash of the user data into the `AWS::EC2::Instance` logical id so any change
   * provisions a fresh instance that actually runs the new user data.
   *
   * Enable it for instances whose {@link additionalUserData} is expected to change
   * over the stack's life (e.g. a config-carrying script). Replacement gives the
   * instance a new private IP, so update any resource that references it.
   *
   * @default false
   */
  readonly userDataCausesReplacement?: boolean;
  /**
   * Cron expression for stopping the instance.
   * If not provided, the instance will not be stopped automatically.
   */
  readonly stopCronSchedule?: string;
  /**
   * Cron expression for starting the instance.
   * If not provided, the instance will not be started automatically.
   */  
  readonly startCronSchedule?: string;
  /**
   * Whether to use a Spot Instance for the EC2 instance.
   * @default false
   */
  readonly isSpotInstance?: boolean;
}

/**
 * Small EC2 test instance (reachable via SSM Session Manager) with its own security
 * group and key pair, and an optional start/stop schedule.
 */
export class TestInstance extends Construct {
  public readonly instance: ec2.IInstance;
  public readonly securityGroup: ec2.ISecurityGroup;
  public readonly subnet: ec2.ISubnet;

  /** Creates the security group, key pair, instance and optional start/stop schedules. */
  constructor(scope: Construct, id: string, props: TestEC2InstanceProps) {
    super(scope, id);

    //const accountId = cdk.Stack.of(this).account;
    const region = cdk.Stack.of(this).region;

    const isSpotInstance = props.isSpotInstance ?? false;

    // Create a security group for your EC2 instance
    this.securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc: props.vpc,
      allowAllOutbound: true,    
    });
    // allow VPC internal traffic
    this.securityGroup.addIngressRule(
      ec2.Peer.ipv4(props.vpc.vpcCidrBlock),
      ec2.Port.allTraffic(),
      'Allow all traffic within VPC'
    );
    new cdk.CfnOutput(this, 'EC2SecurityGroupId', {
      value: this.securityGroup.securityGroupId,
    });

    // Create user data for the EC2 instance
    const userData = ec2.UserData.forLinux({ shebang: '#!/bin/bash' });
    userData.addCommands(
      //'dnf install boxes -y',
      'echo "Test EC2 Instance" > /etc/update-motd.d/00-test-instance'
    );
    if (props.additionalUserData) {
      userData.addCommands(...props.additionalUserData);
    }
    // Create a key pair for SSH access
    const keyPair = new ec2.KeyPair(this, 'KeyPair', {
      keyPairName: `${id}-ec2-KeyPair`,
      type: ec2.KeyPairType.ED25519,
      format: ec2.KeyPairFormat.PEM,
    });
    new cdk.CfnOutput(this, 'EC2InstanceKeyPairId', {
      value: keyPair.keyPairId,
    });
    const targetSubnet = props.vpc.selectSubnets(
      props.targetSubnetGroupName
        ? { subnetGroupName: props.targetSubnetGroupName }
        : { subnetType: props.targetSubnetType ?? ec2.SubnetType.PRIVATE_WITH_EGRESS },
    ).subnets[0];
    this.subnet = targetSubnet;
    new cdk.CfnOutput(this, 'EC2InstanceSubnetId', {
      value: targetSubnet.subnetId,
    });
    // Create an EC2 instance for connection testing
    const instance = new ec2.Instance(this, C_RESOURCE, {
      vpc: props.vpc,
      instanceName: [id, 'test', 'instance'].join('/') ,
      instanceType: props.instanceType ?? ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.NANO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        edition: ec2.AmazonLinuxEdition.STANDARD,
        cpuType: ec2.AmazonLinuxCpuType.ARM_64 //X86_64, 
      }),
      vpcSubnets: { subnets: [targetSubnet] },
      securityGroup: this.securityGroup,
      blockDevices: [
          {
              deviceName: '/dev/xvda',
              mappingEnabled: true,
              volume: ec2.BlockDeviceVolume.ebs(8, {
                  encrypted: true,
                  volumeType: ec2.EbsDeviceVolumeType.GP3,
                  deleteOnTermination: true,
              }),
          },
      ],
      //availabilityZone: 'ap-northeast-1a',
      ssmSessionPermissions: true, // Used by SSM session manager
      userData: userData,
      // A running instance does not re-run user data on an in-place update; hash the
      // user data into the logical id so a change replaces the instance instead.
      userDataCausesReplacement: props.userDataCausesReplacement ?? false,
      // Security Hub EC2.8
      // https://docs.aws.amazon.com/ja_jp/securityhub/latest/userguide/ec2-controls.html#ec2-8
      requireImdsv2: true,
      keyPair
    });
    this.instance = instance;
    if (props.additionalSecurityGroups) {
      props.additionalSecurityGroups.forEach((sg) => {
        instance.addSecurityGroup(sg);
      });
    }

    new cdk.CfnOutput(this, "EC2InstanceId", {
        value: this.instance.instanceId,
        description: "Test Instance",
    });

    // Create EventBridge rules for starting/stopping the instance based on cron schedules
    if (props.startCronSchedule && props.stopCronSchedule && !isSpotInstance) {
      
      // AwsSolutions-IAM4
      const role = new iam.Role(this, `InstanceStartStopRole`, {
        roleName: [props.project, props.environment, 'InstanceStartStop', this.instance.instanceId].join('-'),
        assumedBy: new iam.ServicePrincipal('events.amazonaws.com'),
      });
      role.addManagedPolicy(
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonSSMAutomationRole')
      );
      // 起動スケジュール
      new events.CfnRule(this, `EC2StartRule`, {
        name: [props.project, props.environment, 'EC2StartRule', this.instance.instanceId].join('-'),
        description: `${this.instance.instanceId} ${props.startCronSchedule} Start`,
        scheduleExpression: props.startCronSchedule,
        targets: [{
          arn: `arn:aws:ssm:${region}::automation-definition/AWS-StartEC2Instance:$DEFAULT`,
          id: 'TargetEC2Instance1',
          input: `{"InstanceId": ["${this.instance.instanceId}"]}`,
          roleArn: role.roleArn
        }]
      });
      
      // 停止スケジュール
      new events.CfnRule(this, `EC2StopRule`, {
        name: [props.project, props.environment, 'EC2StopRule', this.instance.instanceId].join('-'),
        description: `${this.instance.instanceId} ${props.stopCronSchedule} Stop`,
        scheduleExpression: props.stopCronSchedule,
        targets: [{
          arn: `arn:aws:ssm:${region}::automation-definition/AWS-StopEC2Instance:$DEFAULT`,
          id: 'TargetEC2Instance1',
          input: `{"InstanceId": ["${this.instance.instanceId}"]}`,
          roleArn: role.roleArn
        }]
      });
    }
  }
}
