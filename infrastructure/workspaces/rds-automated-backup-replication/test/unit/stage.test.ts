import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStage, testParams } from '../helpers/build-stage';

describe('RdsAutomatedBackupReplicationStage', () => {
    const { drKeyStack, primaryStack } = buildStage();
    const dr = Template.fromStack(drKeyStack);
    const primary = Template.fromStack(primaryStack);
    const p = testParams().rdsBackupReplication;

    test('puts the key in the DR Region and the database in the primary Region', () => {
        expect(drKeyStack.region).toBe(p.destinationRegion);
        expect(primaryStack.region).toBe('ap-northeast-1');
        expect(primaryStack.dependencies).toContain(drKeyStack);
    });

    test('DR key rotates and is retained when the stack is deleted', () => {
        dr.hasResource('AWS::KMS::Key', {
            Properties: { EnableKeyRotation: true },
            DeletionPolicy: 'Retain',
            UpdateReplacePolicy: 'Retain',
        });
    });

    test('database replicates its automated backups to the DR Region with the DR key', () => {
        primary.hasResourceProperties('AWS::RDS::DBInstance', {
            Engine: 'postgres',
            StorageEncrypted: true,
            BackupRetentionPeriod: p.backupRetentionDays,
            AutomaticBackupReplicationRegion: p.destinationRegion,
            AutomaticBackupReplicationRetentionPeriod: p.replicationRetentionDays,
            // The key ARN is read from the DR Region by the cross-Region reference reader
            AutomaticBackupReplicationKmsKeyId: Match.objectLike({ 'Fn::GetAtt': Match.anyValue() }),
        });
    });

    test('database sits in isolated subnets with no NAT gateway', () => {
        primary.resourceCountIs('AWS::EC2::NatGateway', 0);
        primary.resourceCountIs('AWS::EC2::InternetGateway', 0);
        primary.hasResourceProperties('AWS::RDS::DBInstance', { PubliclyAccessible: false });
    });

    test('check function runs on the configured schedule', () => {
        primary.hasResourceProperties('AWS::Events::Rule', {
            ScheduleExpression: `rate(${p.checkIntervalMinutes} minutes)`,
        });
        primary.hasResourceProperties('AWS::Lambda::Function', {
            Runtime: 'python3.13',
            Architectures: ['arm64'],
            Environment: {
                Variables: Match.objectLike({ DESTINATION_REGION: p.destinationRegion }),
            },
        });
    });

    test('check role can publish metrics only to its own namespace', () => {
        primary.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Action: 'cloudwatch:PutMetricData',
                        Condition: { StringEquals: { 'cloudwatch:namespace': 'example-test/RdsBackupReplication' } },
                    }),
                ]),
            },
        });
    });

    test('unhealthy alarm treats a missing check as breaching', () => {
        primary.hasResourceProperties('AWS::CloudWatch::Alarm', {
            MetricName: 'ReplicationHealthy',
            TreatMissingData: 'breaching',
            EvaluationPeriods: p.unhealthyChecks,
            AlarmActions: Match.anyValue(),
        });
    });

    test('lag, stale source and check-error alarms notify the topic', () => {
        for (const metricName of ['ReplicationLagMinutes', 'SourceBackupAgeMinutes', 'Errors']) {
            primary.hasResourceProperties('AWS::CloudWatch::Alarm', {
                MetricName: metricName,
                AlarmActions: Match.anyValue(),
            });
        }
        primary.resourceCountIs('AWS::CloudWatch::Alarm', 4);
    });

    test('CloudWatch alarms may publish to the topic, whose policy replaces the default one', () => {
        primary.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: Match.objectLike({
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Effect: 'Allow',
                        Action: 'sns:Publish',
                        Principal: { Service: 'cloudwatch.amazonaws.com' },
                    }),
                ]),
            }),
        });
    });

    test('alarm topic is encrypted and enforces TLS', () => {
        primary.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: Match.anyValue() });
        primary.hasResourceProperties('AWS::SNS::TopicPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]),
            },
        });
    });
});

describe('parameter validation', () => {
    test.each([
        ['destination equals primary', { destinationRegion: 'ap-northeast-1' }, /must differ/],
        ['backup retention 0', { backupRetentionDays: 0 }, /backupRetentionDays/],
        ['replication retention 36', { replicationRetentionDays: 36 }, /replicationRetentionDays/],
        ['interval too short', { checkIntervalMinutes: 1 }, /checkIntervalMinutes/],
        ['zero unhealthy checks', { unhealthyChecks: 0 }, /unhealthyChecks/],
        ['negative lag', { maxLagMinutes: -1 }, /maxLagMinutes/],
    ])('%s is rejected', (_name, overrides, message) => {
        expect(() => buildStage(overrides)).toThrow(message);
    });
});
