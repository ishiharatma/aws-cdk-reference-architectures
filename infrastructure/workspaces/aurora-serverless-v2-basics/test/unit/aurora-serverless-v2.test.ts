import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

describe('Aurora Serverless v2 cluster', () => {
    const template = Template.fromStack(buildStack());

    test('scales between 0 ACU (auto-pause after 10 minutes) and the max capacity', () => {
        template.hasResourceProperties('AWS::RDS::DBCluster', {
            Engine: 'aurora-postgresql',
            EngineVersion: '16.13',
            ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 2, SecondsUntilAutoPause: 600 },
        });
    });

    test('is encrypted, has the Data API enabled and IAM authentication on', () => {
        template.hasResourceProperties('AWS::RDS::DBCluster', {
            StorageEncrypted: true,
            EnableHttpEndpoint: true,
            EnableIAMDatabaseAuthentication: true,
            BackupRetentionPeriod: 1,
            DatabaseName: 'appdb',
        });
    });

    test('uses a generated master secret in Secrets Manager', () => {
        template.hasResourceProperties('AWS::SecretsManager::Secret', {
            Name: 'example-test/aurora-sv2/master',
            GenerateSecretString: Match.objectLike({ SecretStringTemplate: '{"username":"dbadmin"}' }),
        });
        template.resourceCountIs('AWS::SecretsManager::SecretTargetAttachment', 1);
    });

    test('writer only by default, as a db.serverless instance', () => {
        template.resourceCountIs('AWS::RDS::DBInstance', 1);
        template.hasResourceProperties('AWS::RDS::DBInstance', { DBInstanceClass: 'db.serverless', PromotionTier: 0 });
    });

    test('runs in isolated subnets without a NAT gateway', () => {
        template.resourceCountIs('AWS::EC2::NatGateway', 0);
        template.resourceCountIs('AWS::EC2::InternetGateway', 0);
        template.hasResourceProperties('AWS::RDS::DBSubnetGroup', {
            SubnetIds: Match.arrayWith([Match.objectLike({ Ref: Match.stringLikeRegexp('isolatedSubnet1') })]),
        });
    });

    test('dev / test: no deletion protection and deleted with the stack', () => {
        template.hasResource('AWS::RDS::DBCluster', {
            DeletionPolicy: 'Delete',
            Properties: Match.objectLike({ DeletionProtection: false }),
        });
    });
});

describe('production-like parameters', () => {
    const template = Template.fromStack(
        buildStack(testParams({ deletionProtection: true, withReader: true, minCapacity: 0.5, backupRetentionDays: 7 })),
    );

    test('deletion protection on and a final snapshot on stack deletion', () => {
        template.hasResource('AWS::RDS::DBCluster', {
            DeletionPolicy: 'Snapshot',
            UpdateReplacePolicy: 'Snapshot',
            Properties: Match.objectLike({ DeletionProtection: true, BackupRetentionPeriod: 7 }),
        });
    });

    test('min capacity 0.5 renders no auto-pause setting', () => {
        const clusters = template.findResources('AWS::RDS::DBCluster');
        const scaling = Object.values(clusters)[0].Properties.ServerlessV2ScalingConfiguration;
        expect(scaling).toEqual({ MinCapacity: 0.5, MaxCapacity: 2 });
    });

    test('adds a tier-1 Serverless v2 reader that scales with the writer', () => {
        template.resourceCountIs('AWS::RDS::DBInstance', 2);
        template.hasResourceProperties('AWS::RDS::DBInstance', { DBInstanceClass: 'db.serverless', PromotionTier: 1 });
    });
});

describe('parameter validation by aws-cdk-lib', () => {
    test('max capacity above 256 ACU is refused at synth time', () => {
        expect(() => buildStack(testParams({ maxCapacity: 300 }))).toThrow(/serverlessV2MaxCapacity must be >= 1 & <= 256/);
    });

    test('auto-pause is refused on an engine version that does not support it (Aurora PostgreSQL 15.4)', () => {
        const stack = new cdk.Stack();
        const vpc = new ec2.Vpc(stack, 'Vpc');
        expect(
            () =>
                new rds.DatabaseCluster(stack, 'Old', {
                    engine: rds.DatabaseClusterEngine.auroraPostgres({ version: rds.AuroraPostgresEngineVersion.VER_15_4 }),
                    serverlessV2MinCapacity: 0,
                    serverlessV2AutoPauseDuration: cdk.Duration.minutes(10),
                    writer: rds.ClusterInstance.serverlessV2('Writer'),
                    vpc,
                }),
        ).toThrow(/auto-pause feature is not supported by aurora-postgresql 15.4/);
    });

    test('capacity must be in 0.5 ACU steps', () => {
        expect(() => buildStack(testParams({ maxCapacity: 2.25 }))).toThrow(/0.5 step increments/);
    });
});

describe('Data API sample function', () => {
    const template = Template.fromStack(buildStack());

    test('runs outside the VPC with the cluster and secret ARNs', () => {
        template.hasResourceProperties('AWS::Lambda::Function', {
            FunctionName: 'example-test-aurora-sv2-query',
            Runtime: 'python3.14',
            Timeout: 90,
            VpcConfig: Match.absent(),
            Environment: {
                Variables: Match.objectLike({
                    DATABASE_NAME: 'appdb',
                    CLUSTER_ARN: Match.anyValue(),
                    SECRET_ARN: Match.anyValue(),
                }),
            },
        });
    });

    test('may run Data API statements on this cluster and read its secret, nothing more', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Action: Match.arrayWith(['rds-data:ExecuteStatement']),
                        Resource: Match.objectLike({ 'Fn::Join': Match.anyValue() }),
                    }),
                    Match.objectLike({
                        Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
                        Resource: { Ref: Match.stringLikeRegexp('ClusterSecretAttachment') },
                    }),
                ]),
            },
        });
    });

    test('inline handler retries while the paused cluster resumes', () => {
        const functions = template.findResources('AWS::Lambda::Function', { Properties: { FunctionName: 'example-test-aurora-sv2-query' } });
        const code = Object.values(functions)[0].Properties.Code.ZipFile as string;
        expect(code).toContain('DatabaseResumingException');
        expect(code).toContain('execute_statement');
    });
});

describe('capacity alarms', () => {
    const template = Template.fromStack(buildStack());

    test('ACUUtilization above the threshold for 3 x 5 minutes, missing data not breaching', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-aurora-sv2-acu-utilization-high',
            MetricName: 'ACUUtilization',
            Namespace: 'AWS/RDS',
            Threshold: 80,
            Period: 300,
            EvaluationPeriods: 3,
            TreatMissingData: 'notBreaching',
            AlarmActions: [{ Ref: Match.stringLikeRegexp('AlarmTopic') }],
        });
    });

    test('ServerlessDatabaseCapacity at the max capacity', () => {
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            AlarmName: 'example-test-aurora-sv2-capacity-at-max',
            MetricName: 'ServerlessDatabaseCapacity',
            Statistic: 'Maximum',
            Threshold: 2,
            ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        });
    });

    test('the alarm topic is encrypted and subscribed by e-mail', () => {
        template.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: Match.anyValue() });
        template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
    });
});
