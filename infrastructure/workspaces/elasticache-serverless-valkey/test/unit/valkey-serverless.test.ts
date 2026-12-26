import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';
import { CACHE_ASIDE_CODE } from 'lib/constructs/cache-aside-code';

describe('ElastiCache Serverless for Valkey', () => {
    const template = Template.fromStack(buildStack());

    test('is a Valkey 8 serverless cache encrypted with the customer managed key', () => {
        template.hasResourceProperties('AWS::ElastiCache::ServerlessCache', {
            ServerlessCacheName: 'example-test-valkey',
            Engine: 'valkey',
            MajorEngineVersion: '8',
            KmsKeyId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^CacheKey'), 'Arn'] },
        });
        template.hasResourceProperties('AWS::KMS::Key', {
            Description: 'Encrypts the ElastiCache Serverless for Valkey data and snapshots',
            EnableKeyRotation: true,
        });
    });

    test('usage limits cap data storage and ECPU per second', () => {
        template.hasResourceProperties('AWS::ElastiCache::ServerlessCache', {
            CacheUsageLimits: {
                DataStorage: { Maximum: 1, Unit: 'GB' },
                ECPUPerSecond: { Maximum: 5000 },
            },
        });
    });

    test('keeps daily snapshots for the configured days', () => {
        template.hasResourceProperties('AWS::ElastiCache::ServerlessCache', {
            SnapshotRetentionLimit: 1,
            DailySnapshotTime: '18:00',
        });
    });

    test('no daily snapshot time when snapshots are disabled', () => {
        const t = Template.fromStack(buildStack(testParams({ snapshotRetentionDays: 0 })));
        t.hasResourceProperties('AWS::ElastiCache::ServerlessCache', {
            SnapshotRetentionLimit: 0,
            DailySnapshotTime: Match.absent(),
        });
    });

    test('runs in the isolated subnets with no NAT gateway or internet gateway', () => {
        template.resourceCountIs('AWS::EC2::NatGateway', 0);
        template.resourceCountIs('AWS::EC2::InternetGateway', 0);
        template.hasResourceProperties('AWS::ElastiCache::ServerlessCache', {
            SubnetIds: [
                { Ref: Match.stringLikeRegexp('isolatedSubnet1') },
                { Ref: Match.stringLikeRegexp('isolatedSubnet2') },
            ],
        });
    });

    test('dev / test: deleted with the stack; retainOnDelete keeps the cache and its key', () => {
        template.hasResource('AWS::ElastiCache::ServerlessCache', { DeletionPolicy: 'Delete' });
        const t = Template.fromStack(buildStack(testParams({ retainOnDelete: true })));
        t.hasResource('AWS::ElastiCache::ServerlessCache', { DeletionPolicy: 'Retain' });
        t.hasResource('AWS::KMS::Key', {
            DeletionPolicy: 'Retain',
            Properties: Match.objectLike({ Description: 'Encrypts the ElastiCache Serverless for Valkey data and snapshots' }),
        });
    });
});

describe('access control', () => {
    const template = Template.fromStack(buildStack());

    test('the default user is switched off', () => {
        template.hasResourceProperties('AWS::ElastiCache::User', {
            UserName: 'default',
            AccessString: 'off -@all',
            Engine: 'valkey',
        });
    });

    test('the application user authenticates with IAM (user ID = user name) and is limited to its key prefix', () => {
        template.hasResourceProperties('AWS::ElastiCache::User', {
            UserId: 'app-user',
            UserName: 'app-user',
            AuthenticationMode: { Type: 'iam' },
            AccessString: 'on ~app:* -@all +@read +@write +@connection',
        });
    });

    test('the cache uses the user group with both users', () => {
        template.hasResourceProperties('AWS::ElastiCache::UserGroup', {
            Engine: 'valkey',
            UserIds: [{ Ref: 'DefaultUser' }, { Ref: 'AppUser' }],
        });
        template.hasResourceProperties('AWS::ElastiCache::ServerlessCache', { UserGroupId: { Ref: 'UserGroup' } });
    });

    test('the consumer role may elasticache:Connect to the cache AND as the app user', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Sid: 'ConnectAsAppUser',
                        Action: 'elasticache:Connect',
                        Resource: [{ 'Fn::GetAtt': ['Cache', 'ARN'] }, { 'Fn::GetAtt': ['AppUser', 'Arn'] }],
                    }),
                ]),
            },
        });
    });

    test('the consumer role can create its VPC network interfaces', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: 'ManageVpcNetworkInterfaces', Action: Match.arrayWith(['ec2:CreateNetworkInterface']) }),
                ]),
            },
        });
    });

    test('rejects invalid parameters at synth time', () => {
        expect(() => buildStack(testParams({ maxDataStorageGb: 0 }))).toThrow(/maxDataStorageGb/);
        expect(() => buildStack(testParams({ maxEcpuPerSecond: 500 }))).toThrow(/maxEcpuPerSecond/);
        expect(() => buildStack(testParams({ appUserName: 'default' }))).toThrow(/appUserName/);
        expect(() => buildStack(testParams({ maxAzs: 1 }))).toThrow(/maxAzs/);
        expect(() => buildStack(testParams({ dailySnapshotTime: '3:00' }))).toThrow(/dailySnapshotTime/);
    });
});

describe('network rules', () => {
    const template = Template.fromStack(buildStack());

    test('the cache accepts 6379 from the consumer security group only', () => {
        template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 1);
        template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
            IpProtocol: 'tcp',
            FromPort: 6379,
            ToPort: 6379,
            GroupId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^CacheSecurityGroup'), 'GroupId'] },
            SourceSecurityGroupId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ConsumerSecurityGroup'), 'GroupId'] },
        });
    });

    test('the consumer may only connect to the cache port', () => {
        template.hasResourceProperties('AWS::EC2::SecurityGroupEgress', {
            IpProtocol: 'tcp',
            FromPort: 6379,
            ToPort: 6379,
            DestinationSecurityGroupId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^CacheSecurityGroup'), 'GroupId'] },
        });
        template.hasResourceProperties('AWS::EC2::SecurityGroup', {
            GroupDescription: 'Valkey cache consumers',
            SecurityGroupEgress: Match.absent(),
        });
    });
});

describe('consumer function', () => {
    const template = Template.fromStack(buildStack());

    test('runs in the VPC with the endpoint, user and key prefix in its environment', () => {
        template.hasResourceProperties('AWS::Lambda::Function', {
            Runtime: 'python3.15',
            VpcConfig: Match.objectLike({ SecurityGroupIds: [{ 'Fn::GetAtt': [Match.stringLikeRegexp('^ConsumerSecurityGroup'), 'GroupId'] }] }),
            Environment: {
                Variables: Match.objectLike({
                    CACHE_ENDPOINT: { 'Fn::GetAtt': ['Cache', 'Endpoint.Address'] },
                    CACHE_PORT: { 'Fn::GetAtt': ['Cache', 'Endpoint.Port'] },
                    CACHE_NAME: 'example-test-valkey',
                    CACHE_USER: 'app-user',
                    KEY_PREFIX: 'app:',
                }),
            },
        });
    });

    test('inline code stays within the 4 KB inline limit and signs a ServerlessCache IAM token', () => {
        expect(CACHE_ASIDE_CODE.length).toBeLessThan(4096);
        expect(CACHE_ASIDE_CODE).toContain('"ResourceType": "ServerlessCache"');
        expect(CACHE_ASIDE_CODE).toContain('\\r\\n');
    });
});

describe('alarms near the usage limits', () => {
    const template = Template.fromStack(buildStack());

    test('BytesUsedForCache at 80% of 1 GB', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            Namespace: 'AWS/ElastiCache',
            MetricName: 'BytesUsedForCache',
            Dimensions: [{ Name: 'clusterId', Value: 'example-test-valkey' }],
            Statistic: 'Maximum',
            Threshold: 800_000_000,
        });
    });

    test('ElastiCacheProcessingUnits at 80% of 5000 ECPU/s per 1-minute sum', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            MetricName: 'ElastiCacheProcessingUnits',
            Statistic: 'Sum',
            Period: 60,
            Threshold: 240_000,
            EvaluationPeriods: 5,
        });
    });

    test('ThrottledCmds above 0, all alarms notify the encrypted topic', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'ThrottledCmds', Threshold: 0 });
        template.resourceCountIs('AWS::CloudWatch::Alarm', 3);
        template.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: Match.anyValue() });
        template.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: 'AllowCloudWatchAlarmsPublish', Principal: { Service: 'cloudwatch.amazonaws.com' } }),
                ]),
            },
        });
    });
});
