import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';

/** Props for {@link Ec2SsmSessionManagerStack}. */
export interface Ec2SsmSessionManagerStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/** Name of the Session Manager preferences document. Session Manager reads exactly this name. */
export const SESSION_PREFERENCES_DOCUMENT_NAME = 'SSM-SessionManagerRunShell';

/**
 * EC2 instance in a private isolated subnet with no inbound rules, no key pair and no public IP,
 * reachable only through Systems Manager Session Manager over interface VPC endpoints.
 */
export class Ec2SsmSessionManagerStack extends cdk.Stack {
    /** The managed instance */
    public readonly instance: ec2.IInstance;
    /** Log group that receives the session logs */
    public readonly sessionLogGroup: logs.ILogGroup;

    /** Creates the VPC, the endpoints, the instance, the session log group and the preferences document. */
    constructor(scope: Construct, id: string, props: Ec2SsmSessionManagerStackProps) {
        super(scope, id, props);
        const p = props.params.sessionManager;
        const prefix = `${props.project}-${props.environment}`;
        validate(p.session.idleSessionTimeoutMinutes, 1, 60, 'idleSessionTimeoutMinutes');
        validate(p.session.maxSessionDurationMinutes, 1, 1440, 'maxSessionDurationMinutes');
        if (!/^[a-z0-9]+g[a-z]*\./.test(p.instanceType)) {
            throw new Error(`instanceType must be a Graviton (arm64) type such as t4g.nano, got ${p.instanceType}`);
        }

        // ---------------------------------------------------------------- Encryption key
        // One customer managed key for the log groups and the session data stream. CloudWatch Logs can use a
        // key only when the key policy allows the regional logs service principal.
        const key = new kms.Key(this, 'SessionKey', {
            alias: `alias/${prefix}-session-manager`,
            description: 'Encrypts the Session Manager logs and session data',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        key.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchLogs',
                principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
                actions: ['kms:Encrypt*', 'kms:Decrypt*', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:Describe*'],
                resources: ['*'],
                conditions: {
                    ArnLike: {
                        'kms:EncryptionContext:aws:logs:arn': `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:*`,
                    },
                },
            }),
        );

        // ---------------------------------------------------------------- Network
        // Only isolated subnets: no internet gateway, no NAT gateway, no route to the internet.
        const vpc = new ec2.Vpc(this, 'Vpc', {
            vpcName: `${prefix}-ssm-vpc`,
            ipAddresses: ec2.IpAddresses.cidr(p.vpcCidr),
            maxAzs: p.maxAzs,
            natGateways: 0,
            subnetConfiguration: [{ name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 28 }],
        });
        const flowLogGroup = new logs.LogGroup(this, 'FlowLogGroup', {
            logGroupName: `/vpc/flow-logs/${prefix}-ssm-vpc`,
            retention: logs.RetentionDays.ONE_MONTH,
            encryptionKey: key,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        vpc.addFlowLog('FlowLog', {
            destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
            trafficType: ec2.FlowLogTrafficType.ALL,
        });

        const instanceSg = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
            vpc,
            securityGroupName: `${prefix}-ssm-instance-sg`,
            description: 'Managed instance: no inbound rules, HTTPS out to the VPC endpoints only',
            allowAllOutbound: false,
        });
        // The subnet has no route to the internet, so HTTPS egress can only reach the interface endpoints and the
        // S3 gateway endpoint (whose managed prefix list ID is not known at synth time without a lookup).
        instanceSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS to the VPC endpoints and the S3 gateway endpoint');

        const endpointSg = new ec2.SecurityGroup(this, 'EndpointSecurityGroup', {
            vpc,
            securityGroupName: `${prefix}-ssm-endpoint-sg`,
            description: 'Interface endpoints: HTTPS from the managed instances',
            allowAllOutbound: false,
        });
        endpointSg.addIngressRule(instanceSg, ec2.Port.tcp(443), 'HTTPS from the managed instances');

        const isolated = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };
        const interfaceServices: Record<string, ec2.InterfaceVpcEndpointAwsService> = {
            Ssm: ec2.InterfaceVpcEndpointAwsService.SSM,
            SsmMessages: ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES,
            Ec2Messages: ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES,
            // Needed because the agent streams the session logs to CloudWatch Logs
            Logs: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
        };
        if (p.session.encryptSessionData) {
            // The agent calls KMS to decrypt the session data key
            interfaceServices.Kms = ec2.InterfaceVpcEndpointAwsService.KMS;
        }
        for (const [name, service] of Object.entries(interfaceServices)) {
            vpc.addInterfaceEndpoint(`${name}Endpoint`, {
                service,
                subnets: isolated,
                securityGroups: [endpointSg],
                privateDnsEnabled: true,
                open: false,
            });
        }
        vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3, subnets: [isolated] });

        // ---------------------------------------------------------------- Session logs
        this.sessionLogGroup = new logs.LogGroup(this, 'SessionLogGroup', {
            logGroupName: `/ssm/session-manager/${prefix}`,
            retention: p.session.logRetentionDays as logs.RetentionDays,
            encryptionKey: key,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        // ---------------------------------------------------------------- Instance role
        const role = new iam.Role(this, 'InstanceRole', {
            roleName: `${prefix}-ssm-instance-role`,
            description: 'Managed instance role: Session Manager core permissions and session logging',
            assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
            managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
        });
        // AmazonSSMManagedInstanceCore does not include CloudWatch Logs: the agent needs these to stream the session
        // log, and DescribeLogGroups (account-wide) to check that the log group is encrypted.
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'WriteSessionLogs',
                actions: ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
                resources: [this.sessionLogGroup.logGroupArn, `${this.sessionLogGroup.logGroupArn}:log-stream:*`],
            }),
        );
        role.addToPolicy(
            new iam.PolicyStatement({ sid: 'CheckLogGroupEncryption', actions: ['logs:DescribeLogGroups'], resources: ['*'] }),
        );
        if (p.session.encryptSessionData) {
            key.grants.decrypt(role);
        }

        // ---------------------------------------------------------------- Instance
        this.instance = new ec2.Instance(this, 'Instance', {
            instanceName: `${prefix}-ssm-managed`,
            vpc,
            vpcSubnets: isolated,
            securityGroup: instanceSg,
            role,
            instanceType: new ec2.InstanceType(p.instanceType),
            machineImage: ec2.MachineImage.latestAmazonLinux2023({ cpuType: ec2.AmazonLinuxCpuType.ARM_64 }),
            associatePublicIpAddress: false,
            requireImdsv2: true,
            detailedMonitoring: p.detailedMonitoring,
            disableApiTermination: p.disableApiTermination,
            // The role is passed in, so do not let CDK add the Session Manager policy a second time
            ssmSessionPermissions: false,
            blockDevices: [
                {
                    deviceName: '/dev/xvda',
                    volume: ec2.BlockDeviceVolume.ebs(p.rootVolumeSizeGiB, {
                        volumeType: ec2.EbsDeviceVolumeType.GP3,
                        encrypted: true,
                        deleteOnTermination: true,
                    }),
                },
            ],
        });

        // ---------------------------------------------------------------- Session preferences
        if (p.session.createPreferencesDocument) {
            const inputs: Record<string, unknown> = {
                s3BucketName: '',
                s3KeyPrefix: '',
                s3EncryptionEnabled: true,
                cloudWatchLogGroupName: this.sessionLogGroup.logGroupName,
                cloudWatchEncryptionEnabled: true,
                cloudWatchStreamingEnabled: true,
                kmsKeyId: p.session.encryptSessionData ? key.keyId : '',
                runAsEnabled: false,
                runAsDefaultUser: '',
                idleSessionTimeout: String(p.session.idleSessionTimeoutMinutes),
                maxSessionDuration: String(p.session.maxSessionDurationMinutes),
                shellProfile: { linux: p.session.linuxShellProfile ?? '', windows: '' },
            };
            new ssm.CfnDocument(this, 'SessionPreferences', {
                name: SESSION_PREFERENCES_DOCUMENT_NAME,
                documentType: 'Session',
                documentFormat: 'JSON',
                updateMethod: 'NewVersion',
                content: {
                    schemaVersion: '1.0',
                    description: 'Session Manager preferences: encrypted CloudWatch Logs streaming and idle timeout',
                    sessionType: 'Standard_Stream',
                    inputs,
                },
            });
        }

        // ---------------------------------------------------------------- Operator policy
        // Not attached to anyone: attach it to the group or permission set of the people who operate the instance.
        const operatorStatements = [
            new iam.PolicyStatement({
                sid: 'StartSessionOnThisInstance',
                actions: ['ssm:StartSession'],
                resources: [
                    `arn:${this.partition}:ec2:${this.region}:${this.account}:instance/${this.instance.instanceId}`,
                    `arn:${this.partition}:ssm:${this.region}:${this.account}:document/${SESSION_PREFERENCES_DOCUMENT_NAME}`,
                    `arn:${this.partition}:ssm:${this.region}::document/AWS-StartPortForwardingSession`,
                ],
                // Makes Session Manager check that the caller may use the session document it asks for
                conditions: { BoolIfExists: { 'ssm:SessionDocumentAccessCheck': 'true' } },
            }),
            new iam.PolicyStatement({
                sid: 'ManageOwnSessions',
                actions: ['ssm:TerminateSession', 'ssm:ResumeSession'],
                resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:session/*`],
                // Session Manager tags every session with the aws:userid of the caller who started it. The session ID
                // is no substitute: it starts with the role session name, while aws:userid is `<role ID>:<session name>`.
                conditions: { StringEquals: { 'ssm:resourceTag/aws:ssmmessages:session-id': '${aws:userid}' } },
            }),
            new iam.PolicyStatement({
                sid: 'ConnectionStatus',
                actions: ['ssm:GetConnectionStatus'],
                resources: [`arn:${this.partition}:ec2:${this.region}:${this.account}:instance/${this.instance.instanceId}`],
            }),
            new iam.PolicyStatement({
                sid: 'DescribeSessions',
                actions: ['ssm:DescribeSessions', 'ssm:DescribeInstanceInformation', 'ec2:DescribeInstances'],
                resources: ['*'],
            }),
        ];
        if (p.session.encryptSessionData) {
            operatorStatements.push(
                new iam.PolicyStatement({ sid: 'SessionDataKey', actions: ['kms:GenerateDataKey'], resources: [key.keyArn] }),
            );
        }
        const operatorPolicy = new iam.ManagedPolicy(this, 'OperatorPolicy', {
            managedPolicyName: `${prefix}-ssm-session-operator`,
            description: 'Start Session Manager sessions (shell and port forwarding) on the sample instance',
            statements: operatorStatements,
        });

        // ---------------------------------------------------------------- Outputs
        new cdk.CfnOutput(this, 'InstanceId', { value: this.instance.instanceId });
        new cdk.CfnOutput(this, 'SessionLogGroupName', { value: this.sessionLogGroup.logGroupName });
        new cdk.CfnOutput(this, 'OperatorPolicyArn', { value: operatorPolicy.managedPolicyArn });
        new cdk.CfnOutput(this, 'StartSessionCommand', {
            value: `aws ssm start-session --target ${this.instance.instanceId} --region ${this.region}`,
        });
        new cdk.CfnOutput(this, 'PortForwardingCommand', {
            value: `aws ssm start-session --target ${this.instance.instanceId} --region ${this.region} --document-name AWS-StartPortForwardingSession --parameters portNumber=80,localPortNumber=8080`,
        });
    }
}

/** Throws when `value` is not an integer in `[min, max]`. */
function validate(value: number, min: number, max: number, name: string): void {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}, got ${value}`);
    }
}
