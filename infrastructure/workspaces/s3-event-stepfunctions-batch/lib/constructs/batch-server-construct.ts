import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * Characters allowed in a key passed to the batch (no quotes, spaces, `$` or backticks).
 *
 * Systems Manager compiles the pattern with RE2, which rejects repeat counts above 1000, so `{1,1024}`
 * fails at deploy time. `+` is enough: S3 already limits a key to 1024 bytes.
 */
export const SAFE_KEY_PATTERN = '^[A-Za-z0-9!_.*()/=-]+$';

/** Props for {@link BatchServerConstruct}. */
export interface BatchServerConstructProps {
    readonly prefix: string;
    readonly vpcCidr: string;
    readonly availabilityZone: string;
    readonly instanceType: string;
    readonly bucket: s3.IBucket;
    readonly inboundPrefix: string;
    readonly outputPrefix: string;
    readonly commandTimeoutSeconds: number;
    readonly logRetention: logs.RetentionDays;
}

/**
 * The resident batch server and the SSM document that runs one batch on it.
 *
 * The server has no inbound rule and no route to the internet: Run Command reaches it through VPC
 * endpoints, and it reads and writes S3 through a gateway endpoint.
 */
export class BatchServerConstruct extends Construct {
    /** Batch server instance ID */
    public readonly instanceId: string;
    /** Name of the SSM document that runs one batch */
    public readonly documentName: string;
    /** Log group that receives the Run Command output */
    public readonly commandLogGroup: logs.ILogGroup;

    /** Creates the VPC, the endpoints, the instance and the document. */
    constructor(scope: Construct, id: string, props: BatchServerConstructProps) {
        super(scope, id);

        const vpc = new ec2.Vpc(this, 'Vpc', {
            ipAddresses: ec2.IpAddresses.cidr(props.vpcCidr),
            availabilityZones: [props.availabilityZone],
            natGateways: 0,
            subnetConfiguration: [{ name: 'Batch', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
            gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
        });
        vpc.addFlowLog('FlowLog', {
            destination: ec2.FlowLogDestination.toCloudWatchLogs(
                new logs.LogGroup(this, 'FlowLogGroup', { retention: props.logRetention, removalPolicy: cdk.RemovalPolicy.DESTROY }),
            ),
        });
        for (const [name, service] of [
            ['Ssm', ec2.InterfaceVpcEndpointAwsService.SSM],
            ['SsmMessages', ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES],
            ['Ec2Messages', ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES],
            ['Logs', ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS],
        ] as const) {
            vpc.addInterfaceEndpoint(`${name}Endpoint`, { service, privateDnsEnabled: true });
        }

        this.commandLogGroup = new logs.LogGroup(this, 'CommandLogGroup', {
            logGroupName: `/${props.prefix}/batch/run-command`,
            retention: props.logRetention,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        const role = new iam.Role(this, 'InstanceRole', {
            assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
            description: 'Batch server: Run Command, the inbound objects and the batch output',
            managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
        });
        props.bucket.grantRead(role, `${props.inboundPrefix}*`);
        props.bucket.grantPut(role, `${props.outputPrefix}*`);
        this.commandLogGroup.grantWrite(role);
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'DescribeLogGroupsForRunCommandOutput',
                actions: ['logs:DescribeLogGroups'],
                resources: ['*'],
            }),
        );

        const securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
            vpc,
            description: 'Batch server: no inbound, HTTPS out to the VPC endpoints',
            allowAllOutbound: true,
        });

        const instance = new ec2.Instance(this, 'Instance', {
            vpc,
            vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
            instanceType: new ec2.InstanceType(props.instanceType),
            machineImage: ec2.MachineImage.latestAmazonLinux2023({
                cpuType: new ec2.InstanceType(props.instanceType).architecture === ec2.InstanceArchitecture.ARM_64
                    ? ec2.AmazonLinuxCpuType.ARM_64
                    : ec2.AmazonLinuxCpuType.X86_64,
            }),
            role,
            securityGroup,
            requireImdsv2: true,
            blockDevices: [
                { deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }) },
            ],
        });
        this.instanceId = instance.instanceId;

        const script = fs.readFileSync(path.join(__dirname, '../../src/ssm/process-object.sh'), 'utf-8');
        const document = new ssm.CfnDocument(this, 'RunBatchDocument', {
            name: `${props.prefix}-run-batch`,
            documentType: 'Command',
            documentFormat: 'JSON',
            updateMethod: 'NewVersion',
            content: {
                schemaVersion: '2.2',
                description: 'Run one batch for an object that arrived in the inbound prefix',
                parameters: {
                    bucket: { type: 'String', description: 'Bucket of the object', allowedPattern: '^[a-z0-9.-]{3,63}$' },
                    key: { type: 'String', description: 'Key of the object', allowedPattern: SAFE_KEY_PATTERN },
                },
                mainSteps: [
                    {
                        action: 'aws:runShellScript',
                        name: 'processObject',
                        inputs: {
                            // Run time limit (default 3600). `TimeoutSeconds` of SendCommand only covers the delivery.
                            timeoutSeconds: String(props.commandTimeoutSeconds),
                            runCommand: [
                                'set -euo pipefail',
                                ...script.split('\n'),
                                `process_object '{{ bucket }}' '{{ key }}' '${props.outputPrefix}'`,
                            ],
                        },
                    },
                ],
            },
        });
        this.documentName = document.ref;
    }
}
