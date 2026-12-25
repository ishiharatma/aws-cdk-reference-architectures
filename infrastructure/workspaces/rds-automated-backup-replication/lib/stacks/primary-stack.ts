import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { RdsBackupReplicationParams } from 'lib/types';
import { ReplicationMonitoringConstruct } from 'lib/constructs/replication-monitoring-construct';

/** Props for {@link PrimaryStack}. */
export interface PrimaryStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: string;
    readonly params: RdsBackupReplicationParams;
    /** Key in the DR Region that encrypts the replicated backups */
    readonly replicationKey: kms.IKey;
}

/**
 * Primary Region: a sample PostgreSQL instance whose automated backups RDS replicates to the DR Region,
 * and the scheduled check that alarms when the replication breaks or falls behind.
 */
export class PrimaryStack extends cdk.Stack {
    /** Creates the VPC, the database, the replication and its monitoring. */
    constructor(scope: Construct, id: string, props: PrimaryStackProps) {
        super(scope, id, props);
        const p = props.params;
        validateParams(p, this.region);
        const prefix = `${props.project}-${props.environment}`;

        const vpc = new ec2.Vpc(this, 'Vpc', {
            ipAddresses: ec2.IpAddresses.cidr(p.vpcCidr),
            availabilityZones: p.availabilityZones,
            natGateways: 0,
            subnetConfiguration: [{ name: 'Data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
        });
        vpc.addFlowLog('FlowLog', {
            destination: ec2.FlowLogDestination.toCloudWatchLogs(
                new logs.LogGroup(this, 'FlowLogGroup', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY }),
            ),
        });

        const storageKey = new kms.Key(this, 'StorageKey', {
            alias: `alias/${prefix}-rds-storage`,
            description: 'Encrypts the sample database storage and its automated backups in the primary Region',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        const database = new rds.DatabaseInstance(this, 'Database', {
            engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17 }),
            instanceType: new ec2.InstanceType(p.instanceType),
            vpc,
            vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
            multiAz: false,
            allocatedStorage: 20,
            storageType: rds.StorageType.GP3,
            storageEncrypted: true,
            storageEncryptionKey: storageKey,
            credentials: rds.Credentials.fromGeneratedSecret('postgres'),
            backupRetention: cdk.Duration.days(p.backupRetentionDays),
            deletionProtection: false,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
            cloudwatchLogsExports: ['postgresql'],
            iamAuthentication: true,
            enablePerformanceInsights: true,
            performanceInsightEncryptionKey: storageKey,
        });

        // DatabaseInstance has no property for automated backup replication yet; set it on the L1 resource.
        const cfnDatabase = database.node.defaultChild as rds.CfnDBInstance;
        cfnDatabase.automaticBackupReplicationRegion = p.destinationRegion;
        cfnDatabase.automaticBackupReplicationKmsKeyId = props.replicationKey.keyArn;
        cfnDatabase.automaticBackupReplicationRetentionPeriod = p.replicationRetentionDays;

        const topicKey = new kms.Key(this, 'AlarmTopicKey', {
            alias: `alias/${prefix}-dr-alarm-topic`,
            description: 'Encrypts the DR alarm topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        topicKey.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarms',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                resources: ['*'],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        const topic = new sns.Topic(this, 'AlarmTopic', {
            topicName: `${prefix}-dr-alarms`,
            masterKey: topicKey,
            enforceSSL: true,
        });
        // `enforceSSL` creates a topic policy, which replaces the default policy that let this account's alarms
        // publish. Without this statement every alarm action fails with "not authorized to perform: SNS:Publish".
        topic.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsPublish',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['sns:Publish'],
                resources: [topic.topicArn],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        if (p.notificationEmail) {
            topic.addSubscription(new subscriptions.EmailSubscription(p.notificationEmail));
        }

        new ReplicationMonitoringConstruct(this, 'ReplicationMonitoring', {
            prefix,
            dbInstanceIdentifier: database.instanceIdentifier,
            dbInstanceArn: database.instanceArn,
            destinationRegion: p.destinationRegion,
            checkIntervalMinutes: p.checkIntervalMinutes,
            unhealthyChecks: p.unhealthyChecks,
            maxLagMinutes: p.maxLagMinutes,
            maxSourceAgeMinutes: p.maxSourceAgeMinutes,
            topic,
        });

        new cdk.CfnOutput(this, 'DbInstanceIdentifier', { value: database.instanceIdentifier });
        new cdk.CfnOutput(this, 'DestinationRegion', { value: p.destinationRegion });
    }
}

/** Reject parameters that RDS would refuse at deploy time or that make the alarms meaningless. */
function validateParams(p: RdsBackupReplicationParams, primaryRegion: string): void {
    if (p.destinationRegion === primaryRegion) {
        throw new Error('rdsBackupReplication.destinationRegion must differ from the primary Region');
    }
    for (const [name, value] of [['backupRetentionDays', p.backupRetentionDays], ['replicationRetentionDays', p.replicationRetentionDays]] as const) {
        if (!Number.isInteger(value) || value < 1 || value > 35) {
            throw new Error(`rdsBackupReplication.${name}: an integer from 1 to 35 is required (automated backups must be on to replicate)`);
        }
    }
    if (!Number.isInteger(p.checkIntervalMinutes) || p.checkIntervalMinutes < 5 || p.checkIntervalMinutes > 60) {
        throw new Error('rdsBackupReplication.checkIntervalMinutes: an integer from 5 to 60 is required');
    }
    if (!Number.isInteger(p.unhealthyChecks) || p.unhealthyChecks < 1 || p.unhealthyChecks > 24) {
        throw new Error('rdsBackupReplication.unhealthyChecks: an integer from 1 to 24 is required');
    }
    if (p.maxLagMinutes <= 0 || p.maxSourceAgeMinutes <= 0) {
        throw new Error('rdsBackupReplication.maxLagMinutes and maxSourceAgeMinutes must be positive');
    }
}
