import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { DATA_API_QUERY_CODE } from 'lib/constructs/data-api-query-code';

/** Props for {@link AuroraServerlessV2BasicsStack}. */
export interface AuroraServerlessV2BasicsStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/**
 * Aurora PostgreSQL Serverless v2 that can scale to zero, queried through the RDS Data API by a
 * Lambda function outside the VPC, with alarms on the Serverless v2 capacity metrics.
 */
export class AuroraServerlessV2BasicsStack extends cdk.Stack {
    /** The Aurora cluster */
    public readonly cluster: rds.IDatabaseCluster;
    /** The sample Data API function */
    public readonly queryFunction: lambda.IFunction;

    /** Creates the VPC, the cluster, the sample function and the alarms. */
    constructor(scope: Construct, id: string, props: AuroraServerlessV2BasicsStackProps) {
        super(scope, id, props);
        const p = props.params.aurora;
        const prefix = `${props.project}-${props.environment}`;
        // Production keeps a final snapshot; dev / test delete everything with the stack.
        const removalPolicy = p.deletionProtection ? cdk.RemovalPolicy.SNAPSHOT : cdk.RemovalPolicy.DESTROY;
        const logRemovalPolicy = p.deletionProtection ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;

        // -----------------------------------------------------------------------------------------
        // Network: isolated subnets only. Nothing in this pattern needs a route to the internet:
        // the database is reached through the Data API, which is an AWS API, not the VPC.
        // -----------------------------------------------------------------------------------------
        const vpc = new ec2.Vpc(this, 'Vpc', {
            vpcName: `${prefix}-aurora-vpc`,
            ipAddresses: ec2.IpAddresses.cidr(p.vpcCidr),
            maxAzs: p.maxAzs,
            natGateways: 0,
            subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
        });
        vpc.addFlowLog('FlowLog', {
            trafficType: ec2.FlowLogTrafficType.REJECT,
            destination: ec2.FlowLogDestination.toCloudWatchLogs(
                new logs.LogGroup(this, 'FlowLogGroup', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: logRemovalPolicy }),
            ),
        });

        // -----------------------------------------------------------------------------------------
        // Aurora PostgreSQL Serverless v2
        // -----------------------------------------------------------------------------------------
        const scaleToZero = p.minCapacity === 0;
        const cluster = new rds.DatabaseCluster(this, 'Cluster', {
            clusterIdentifier: `${prefix}-aurora-sv2`,
            // Auto-pause (min 0 ACU) needs Aurora PostgreSQL 16.3+ / 15.7+ / 14.12+ / 13.15+;
            // aws-cdk-lib refuses serverlessV2AutoPauseDuration on older versions at synth time.
            engine: rds.DatabaseClusterEngine.auroraPostgres({ version: rds.AuroraPostgresEngineVersion.VER_16_13 }),
            // Master password generated into Secrets Manager; the Data API authenticates with this secret.
            credentials: rds.Credentials.fromGeneratedSecret('dbadmin', { secretName: `${prefix}/aurora-sv2/master` }),
            defaultDatabaseName: p.databaseName,
            serverlessV2MinCapacity: p.minCapacity,
            serverlessV2MaxCapacity: p.maxCapacity,
            serverlessV2AutoPauseDuration: scaleToZero ? cdk.Duration.minutes(p.autoPauseMinutes) : undefined,
            writer: rds.ClusterInstance.serverlessV2('Writer', { autoMinorVersionUpgrade: true }),
            // Tier 1 reader: scales together with the writer, so it can take over after a failover at the same size.
            readers: p.withReader
                ? [rds.ClusterInstance.serverlessV2('Reader', { scaleWithWriter: true, autoMinorVersionUpgrade: true })]
                : undefined,
            vpc,
            vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
            storageEncrypted: true,
            enableDataApi: true,
            iamAuthentication: true,
            backup: { retention: cdk.Duration.days(p.backupRetentionDays) },
            deletionProtection: p.deletionProtection,
            removalPolicy,
        });
        this.cluster = cluster;
        const secret = cluster.secret;
        if (!secret) {
            throw new Error('The cluster has no generated secret');
        }

        // -----------------------------------------------------------------------------------------
        // Sample consumer: a Lambda function OUTSIDE the VPC that queries through the Data API.
        // No security group rule, no VPC ENI, no connection pool: IAM decides who can run SQL.
        // -----------------------------------------------------------------------------------------
        const functionName = `${prefix}-aurora-sv2-query`;
        const queryLogGroup = new logs.LogGroup(this, 'QueryFunctionLogGroup', {
            logGroupName: `/aws/lambda/${functionName}`,
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: logRemovalPolicy,
        });
        const queryRole = new iam.Role(this, 'QueryFunctionRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Sample Data API function: writes its own log group and runs SQL through the Data API',
        });
        queryRole.addToPolicy(
            new iam.PolicyStatement({
                actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
                resources: [`${queryLogGroup.logGroupArn}`],
            }),
        );
        const queryFunction = new lambda.Function(this, 'QueryFunction', {
            functionName,
            description: 'Runs a read-only statement on the Aurora Serverless v2 cluster through the RDS Data API',
            runtime: lambda.Runtime.PYTHON_3_14,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromInline(DATA_API_QUERY_CODE),
            role: queryRole,
            logGroup: queryLogGroup,
            memorySize: 128,
            // Long enough to wait for a resume from 0 ACU
            timeout: cdk.Duration.seconds(90),
            environment: {
                CLUSTER_ARN: cluster.clusterArn,
                SECRET_ARN: secret.secretArn,
                DATABASE_NAME: p.databaseName,
                MAX_RESUME_WAIT_SECONDS: '60',
            },
        });
        // rds-data:* statement actions on this cluster + read of the master secret
        cluster.grantDataApiAccess(queryFunction);
        this.queryFunction = queryFunction;

        // -----------------------------------------------------------------------------------------
        // Alarms on the Serverless v2 capacity metrics
        // -----------------------------------------------------------------------------------------
        // CloudWatch alarms can publish to an encrypted topic only with a customer managed key whose policy allows them.
        const topicKey = new kms.Key(this, 'AlarmTopicKey', {
            alias: `alias/${prefix}-aurora-sv2-alarms`,
            description: 'Encrypts the Aurora Serverless v2 alarm topic',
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
            topicName: `${prefix}-aurora-sv2-alarms`,
            masterKey: topicKey,
            enforceSSL: true,
        });
        // enforceSSL creates a topic policy, which replaces the default one: allow the alarms explicitly.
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
        const alarmAction = new cwActions.SnsAction(topic);

        // ACUUtilization = capacity in use / max capacity. Sustained high values mean the max ACU is too low.
        const acuUtilization = new cloudwatch.Alarm(this, 'AcuUtilizationAlarm', {
            alarmName: `${prefix}-aurora-sv2-acu-utilization-high`,
            alarmDescription: `ACUUtilization above ${p.acuUtilizationAlarmPercent}% for 15 minutes: the cluster runs close to serverlessV2MaxCapacity (${p.maxCapacity} ACU). Raise the max capacity or tune the workload.`,
            metric: cluster.metricACUUtilization({ period: cdk.Duration.minutes(5) }),
            threshold: p.acuUtilizationAlarmPercent,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            evaluationPeriods: 3,
            datapointsToAlarm: 3,
            // A paused cluster (0 ACU) is healthy, not an error
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        // ServerlessDatabaseCapacity at the ceiling: the instance cannot grow any further.
        const capacityAtMax = new cloudwatch.Alarm(this, 'CapacityAtMaxAlarm', {
            alarmName: `${prefix}-aurora-sv2-capacity-at-max`,
            alarmDescription: `ServerlessDatabaseCapacity reached serverlessV2MaxCapacity (${p.maxCapacity} ACU) for 15 minutes.`,
            metric: cluster.metricServerlessDatabaseCapacity({ period: cdk.Duration.minutes(5), statistic: 'Maximum' }),
            threshold: p.maxCapacity,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            evaluationPeriods: 3,
            datapointsToAlarm: 3,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        for (const alarm of [acuUtilization, capacityAtMax]) {
            alarm.addAlarmAction(alarmAction);
            alarm.addOkAction(alarmAction);
        }

        // -----------------------------------------------------------------------------------------
        // Outputs
        // -----------------------------------------------------------------------------------------
        new cdk.CfnOutput(this, 'ClusterArn', { value: cluster.clusterArn });
        new cdk.CfnOutput(this, 'SecretArn', { value: secret.secretArn });
        new cdk.CfnOutput(this, 'DatabaseName', { value: p.databaseName });
        new cdk.CfnOutput(this, 'QueryFunctionName', { value: queryFunction.functionName });
        new cdk.CfnOutput(this, 'AlarmTopicArn', { value: topic.topicArn });
    }
}
