import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { ValkeyServerlessParams } from 'lib/types';
import { CACHE_ASIDE_CODE } from 'lib/constructs/cache-aside-code';

/** Props for {@link ElastiCacheServerlessValkeyStack}. */
export interface ElastiCacheServerlessValkeyStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/** Bytes per GB as ElastiCache counts the data storage limit (decimal GB). */
const BYTES_PER_GB = 1_000_000_000;

/** Port of the primary endpoint of a serverless cache (the reader endpoint is 6380). */
const VALKEY_PORT = 6379;

/** Fails at synth time on values the ElastiCache API would reject at deploy time. */
function validate(p: ValkeyServerlessParams): void {
    if (p.maxAzs < 2 || p.maxAzs > 3) {
        throw new Error(`maxAzs must be 2 or 3 (a serverless cache takes subnets in 2 or 3 AZs), got ${p.maxAzs}`);
    }
    if (p.maxDataStorageGb < 1 || p.maxDataStorageGb > 5000) {
        throw new Error(`maxDataStorageGb must be between 1 and 5000, got ${p.maxDataStorageGb}`);
    }
    if (p.maxEcpuPerSecond < 1000 || p.maxEcpuPerSecond > 15_000_000) {
        throw new Error(`maxEcpuPerSecond must be between 1000 and 15000000, got ${p.maxEcpuPerSecond}`);
    }
    if (!Number.isInteger(p.snapshotRetentionDays) || p.snapshotRetentionDays < 0 || p.snapshotRetentionDays > 35) {
        throw new Error(`snapshotRetentionDays must be an integer between 0 and 35, got ${p.snapshotRetentionDays}`);
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(p.dailySnapshotTime)) {
        throw new Error(`dailySnapshotTime must be HH:MM (UTC), got ${p.dailySnapshotTime}`);
    }
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(p.appUserName) || p.appUserName === 'default') {
        throw new Error(`appUserName must be lowercase letters, digits and hyphens, start with a letter and not be "default", got ${p.appUserName}`);
    }
    if (!p.appKeyPattern.endsWith('*')) {
        throw new Error(`appKeyPattern must be a prefix pattern ending with "*", got ${p.appKeyPattern}`);
    }
}

/**
 * ElastiCache Serverless for Valkey in isolated subnets, encrypted with a customer managed key,
 * capped by usage limits, reached by an IAM-authenticated user from a Lambda function in the same VPC,
 * with alarms that fire before the usage limits are hit.
 */
export class ElastiCacheServerlessValkeyStack extends cdk.Stack {
    /** The serverless cache */
    public readonly cache: elasticache.CfnServerlessCache;
    /** The sample consumer function */
    public readonly consumerFunction: lambda.IFunction;
    /** Security group of the cache consumers (the only source allowed to the cache port) */
    public readonly consumerSecurityGroup: ec2.ISecurityGroup;

    /** Creates the VPC, the key, the users, the cache, the consumer function and the alarms. */
    constructor(scope: Construct, id: string, props: ElastiCacheServerlessValkeyStackProps) {
        super(scope, id, props);
        const p = props.params.valkey;
        validate(p);
        const prefix = `${props.project}-${props.environment}`;
        const removalPolicy = p.retainOnDelete ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;
        const cacheName = `${prefix}-valkey`;

        // -----------------------------------------------------------------------------------------
        // Network: isolated subnets only. The cache and the consumer talk inside the VPC; the
        // consumer signs its IAM token locally, so no AWS API endpoint or NAT gateway is needed.
        // -----------------------------------------------------------------------------------------
        const vpc = new ec2.Vpc(this, 'Vpc', {
            vpcName: `${prefix}-valkey-vpc`,
            ipAddresses: ec2.IpAddresses.cidr(p.vpcCidr),
            maxAzs: p.maxAzs,
            natGateways: 0,
            subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
        });
        vpc.addFlowLog('FlowLog', {
            trafficType: ec2.FlowLogTrafficType.REJECT,
            destination: ec2.FlowLogDestination.toCloudWatchLogs(
                new logs.LogGroup(this, 'FlowLogGroup', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy }),
            ),
        });

        // The consumer may only open connections to the cache port; the cache only accepts the consumer.
        const consumerSg = new ec2.SecurityGroup(this, 'ConsumerSecurityGroup', {
            vpc,
            description: 'Valkey cache consumers',
            allowAllOutbound: false,
        });
        const cacheSg = new ec2.SecurityGroup(this, 'CacheSecurityGroup', {
            vpc,
            description: 'ElastiCache Serverless for Valkey: port 6379 from the consumer security group only',
            allowAllOutbound: false,
        });
        cacheSg.addIngressRule(consumerSg, ec2.Port.tcp(VALKEY_PORT), 'Valkey primary endpoint from consumers');
        consumerSg.addEgressRule(cacheSg, ec2.Port.tcp(VALKEY_PORT), 'Valkey primary endpoint');
        this.consumerSecurityGroup = consumerSg;

        // -----------------------------------------------------------------------------------------
        // Encryption at rest with a customer managed key (in transit, TLS is always required by
        // serverless caches: there is no setting to turn it off).
        // -----------------------------------------------------------------------------------------
        const cacheKey = new kms.Key(this, 'CacheKey', {
            alias: `alias/${prefix}-valkey`,
            description: 'Encrypts the ElastiCache Serverless for Valkey data and snapshots',
            enableKeyRotation: true,
            removalPolicy,
        });

        // -----------------------------------------------------------------------------------------
        // Access control (RBAC): a disabled "default" user and an IAM-authenticated application user.
        // -----------------------------------------------------------------------------------------
        // The "default" user is what a client gets without AUTH. It is switched off, so every
        // connection has to authenticate as a named user.
        const defaultUser = new elasticache.CfnUser(this, 'DefaultUser', {
            engine: 'valkey',
            userId: `${prefix}-valkey-default`,
            userName: 'default',
            accessString: 'off -@all',
            noPasswordRequired: true,
        });
        // IAM authentication: user ID and user name must be the same; the password is a SigV4 token
        // that the client signs with the credentials of its IAM role. No secret to store or rotate.
        const appUser = new elasticache.CfnUser(this, 'AppUser', {
            engine: 'valkey',
            userId: p.appUserName,
            userName: p.appUserName,
            authenticationMode: { Type: 'iam' },
            accessString: `on ~${p.appKeyPattern} -@all +@read +@write +@connection`,
        });
        const userGroup = new elasticache.CfnUserGroup(this, 'UserGroup', {
            engine: 'valkey',
            userGroupId: `${prefix}-valkey-users`,
            userIds: [defaultUser.ref, appUser.ref],
        });

        // -----------------------------------------------------------------------------------------
        // ElastiCache Serverless for Valkey (no L2 construct in aws-cdk-lib: L1 CfnServerlessCache)
        // -----------------------------------------------------------------------------------------
        const cache = new elasticache.CfnServerlessCache(this, 'Cache', {
            serverlessCacheName: cacheName,
            description: 'Serverless Valkey cache (cache-aside sample)',
            engine: 'valkey',
            majorEngineVersion: p.majorEngineVersion,
            subnetIds: vpc.isolatedSubnets.map((subnet) => subnet.subnetId),
            securityGroupIds: [cacheSg.securityGroupId],
            kmsKeyId: cacheKey.keyArn,
            userGroupId: userGroup.ref,
            // Usage limits are the cost ceiling: storage is billed per GB-hour, requests per ECPU.
            cacheUsageLimits: {
                dataStorage: { maximum: p.maxDataStorageGb, unit: 'GB' },
                ecpuPerSecond: { maximum: p.maxEcpuPerSecond },
            },
            snapshotRetentionLimit: p.snapshotRetentionDays,
            dailySnapshotTime: p.snapshotRetentionDays > 0 ? p.dailySnapshotTime : undefined,
        });
        cache.applyRemovalPolicy(removalPolicy);
        this.cache = cache;

        // -----------------------------------------------------------------------------------------
        // Sample consumer: a Lambda function in the VPC that does one cache-aside read.
        // -----------------------------------------------------------------------------------------
        const functionName = `${prefix}-valkey-consumer`;
        const consumerLogGroup = new logs.LogGroup(this, 'ConsumerFunctionLogGroup', {
            logGroupName: `/aws/lambda/${functionName}`,
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy,
        });
        const consumerRole = new iam.Role(this, 'ConsumerFunctionRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Valkey consumer: VPC ENIs, its own log group and elasticache:Connect as the app user',
        });
        consumerLogGroup.grants.write(consumerRole);
        // IAM authentication needs elasticache:Connect on BOTH the cache and the user.
        consumerRole.addToPolicy(
            new iam.PolicyStatement({
                sid: 'ConnectAsAppUser',
                actions: ['elasticache:Connect'],
                resources: [cache.attrArn, appUser.attrArn],
            }),
        );
        // With an explicit role, lambda.Function in a VPC does NOT attach AWSLambdaVPCAccessExecutionRole
        // (it does that only for the role it creates itself): grant the ENI actions explicitly.
        consumerRole.addToPolicy(
            new iam.PolicyStatement({
                sid: 'ManageVpcNetworkInterfaces',
                actions: [
                    'ec2:CreateNetworkInterface',
                    'ec2:DescribeNetworkInterfaces',
                    'ec2:DescribeSubnets',
                    'ec2:DeleteNetworkInterface',
                    'ec2:AssignPrivateIpAddresses',
                    'ec2:UnassignPrivateIpAddresses',
                ],
                resources: ['*'],
            }),
        );
        const consumerFunction = new lambda.Function(this, 'ConsumerFunction', {
            functionName,
            description: 'Cache-aside sample: GET a key from Valkey, SET it with a TTL on a miss',
            runtime: lambda.Runtime.PYTHON_3_15,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromInline(CACHE_ASIDE_CODE),
            role: consumerRole,
            logGroup: consumerLogGroup,
            memorySize: 128,
            timeout: cdk.Duration.seconds(15),
            vpc,
            vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
            securityGroups: [consumerSg],
            environment: {
                CACHE_ENDPOINT: cache.attrEndpointAddress,
                CACHE_PORT: cache.attrEndpointPort,
                CACHE_NAME: cacheName,
                CACHE_USER: p.appUserName,
                KEY_PREFIX: p.appKeyPattern.slice(0, -1),
                TTL_SECONDS: '300',
            },
        });
        this.consumerFunction = consumerFunction;

        // -----------------------------------------------------------------------------------------
        // Alarms before the usage limits are reached (at the limit, writes fail / requests throttle)
        // -----------------------------------------------------------------------------------------
        const topicKey = new kms.Key(this, 'AlarmTopicKey', {
            alias: `alias/${prefix}-valkey-alarms`,
            description: 'Encrypts the Valkey alarm topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        // CloudWatch alarms can publish to an encrypted topic only with a CMK whose policy allows them.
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
            topicName: `${prefix}-valkey-alarms`,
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

        // Serverless cache metrics use the dimension clusterId = serverless cache name.
        const cacheMetric = (metricName: string, statistic: string, period: cdk.Duration) =>
            new cloudwatch.Metric({
                namespace: 'AWS/ElastiCache',
                metricName,
                dimensionsMap: { clusterId: cacheName },
                statistic,
                period,
            });

        const storageThresholdBytes = Math.floor((p.maxDataStorageGb * BYTES_PER_GB * p.storageAlarmPercent) / 100);
        const storageAlarm = new cloudwatch.Alarm(this, 'DataStorageAlarm', {
            alarmName: `${prefix}-valkey-data-storage-high`,
            alarmDescription: `BytesUsedForCache above ${p.storageAlarmPercent}% of the ${p.maxDataStorageGb} GB data storage limit. At the limit the cache evicts keys or rejects writes. Raise maxDataStorageGb or shorten TTLs.`,
            metric: cacheMetric('BytesUsedForCache', 'Maximum', cdk.Duration.minutes(5)),
            threshold: storageThresholdBytes,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            evaluationPeriods: 3,
            datapointsToAlarm: 3,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        // ElastiCacheProcessingUnits is a count per datapoint: per 1-minute period the limit is maxEcpuPerSecond x 60.
        const ecpuThresholdPerMinute = Math.floor((p.maxEcpuPerSecond * 60 * p.ecpuAlarmPercent) / 100);
        const ecpuAlarm = new cloudwatch.Alarm(this, 'EcpuAlarm', {
            alarmName: `${prefix}-valkey-ecpu-high`,
            alarmDescription: `ElastiCacheProcessingUnits above ${p.ecpuAlarmPercent}% of the ${p.maxEcpuPerSecond} ECPU/s limit for 5 minutes. At the limit requests are throttled. Raise maxEcpuPerSecond or reduce the request rate.`,
            metric: cacheMetric('ElastiCacheProcessingUnits', 'Sum', cdk.Duration.minutes(1)),
            threshold: ecpuThresholdPerMinute,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            evaluationPeriods: 5,
            datapointsToAlarm: 5,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        // Throttled commands mean the ECPU limit (or a scaling step) is already hurting clients.
        const throttledAlarm = new cloudwatch.Alarm(this, 'ThrottledCmdsAlarm', {
            alarmName: `${prefix}-valkey-throttled-commands`,
            alarmDescription: 'ThrottledCmds above 0: requests were throttled by the ECPU usage limit or while the cache was scaling.',
            metric: cacheMetric('ThrottledCmds', 'Sum', cdk.Duration.minutes(1)),
            threshold: 0,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            evaluationPeriods: 3,
            datapointsToAlarm: 2,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        for (const alarm of [storageAlarm, ecpuAlarm, throttledAlarm]) {
            alarm.addAlarmAction(alarmAction);
            alarm.addOkAction(alarmAction);
        }

        // -----------------------------------------------------------------------------------------
        // Outputs
        // -----------------------------------------------------------------------------------------
        new cdk.CfnOutput(this, 'CacheName', { value: cacheName });
        new cdk.CfnOutput(this, 'CacheEndpoint', { value: `${cache.attrEndpointAddress}:${cache.attrEndpointPort}` });
        new cdk.CfnOutput(this, 'ReaderEndpoint', { value: `${cache.attrReaderEndpointAddress}:${cache.attrReaderEndpointPort}` });
        new cdk.CfnOutput(this, 'AppUserName', { value: p.appUserName });
        new cdk.CfnOutput(this, 'ConsumerFunctionName', { value: consumerFunction.functionName });
        new cdk.CfnOutput(this, 'ConsumerSecurityGroupId', { value: consumerSg.securityGroupId });
        new cdk.CfnOutput(this, 'AlarmTopicArn', { value: topic.topicArn });
    }
}
