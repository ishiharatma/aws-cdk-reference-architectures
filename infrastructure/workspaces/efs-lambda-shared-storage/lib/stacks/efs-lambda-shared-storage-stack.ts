import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { FileConsumerFunctionConstruct } from 'lib/constructs/file-consumer-function-construct';
import { SharedFileSystemConstruct } from 'lib/constructs/shared-file-system-construct';

/** Props for {@link EfsLambdaSharedStorageStack}. */
export interface EfsLambdaSharedStorageStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/**
 * VPC with isolated subnets, an encrypted EFS file system with an access point, and a Lambda function that
 * mounts it.
 */
export class EfsLambdaSharedStorageStack extends cdk.Stack {
    /** The VPC */
    public readonly vpc: ec2.IVpc;
    /** The file system and its access point */
    public readonly storage: SharedFileSystemConstruct;
    /** The Lambda consumer */
    public readonly consumer: FileConsumerFunctionConstruct;

    /** Creates the network, the file system and the consumer function. */
    constructor(scope: Construct, id: string, props: EfsLambdaSharedStorageStackProps) {
        super(scope, id, props);
        const p = props.params.sharedStorage;
        const prefix = `${props.project}-${props.environment}`;

        // Isolated subnets only: Lambda reaches EFS through the mount targets in the VPC, and Lambda sends its
        // logs through the Lambda service, so neither needs a NAT gateway or a VPC endpoint.
        const vpc = new ec2.Vpc(this, 'Vpc', {
            ipAddresses: ec2.IpAddresses.cidr(p.network.vpcCidr),
            maxAzs: p.network.maxAzs,
            natGateways: 0,
            subnetConfiguration: [{ name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
        });
        this.vpc = vpc;
        vpc.addFlowLog('FlowLog', {
            destination: ec2.FlowLogDestination.toCloudWatchLogs(
                new logs.LogGroup(this, 'FlowLogGroup', {
                    retention: logs.RetentionDays.ONE_WEEK,
                    removalPolicy: cdk.RemovalPolicy.DESTROY,
                }),
            ),
            trafficType: ec2.FlowLogTrafficType.REJECT,
        });
        const subnets: ec2.SubnetSelection = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

        this.storage = new SharedFileSystemConstruct(this, 'Storage', {
            vpc: this.vpc,
            vpcSubnets: subnets,
            fileSystemName: `${prefix}-shared`,
            fileSystem: p.fileSystem,
            accessPoint: p.accessPoint,
        });

        this.consumer = new FileConsumerFunctionConstruct(this, 'Consumer', {
            vpc: this.vpc,
            vpcSubnets: subnets,
            accessPoint: this.storage.accessPoint,
            functionName: `${prefix}-efs-file-consumer`,
            function: p.function,
        });

        new cdk.CfnOutput(this, 'FileSystemId', { value: this.storage.fileSystem.fileSystemId });
        new cdk.CfnOutput(this, 'AccessPointId', { value: this.storage.accessPoint.accessPointId });
        new cdk.CfnOutput(this, 'FileSystemSecurityGroupId', { value: this.storage.securityGroup.securityGroupId });
        new cdk.CfnOutput(this, 'FunctionName', { value: this.consumer.function.functionName });
    }
}
