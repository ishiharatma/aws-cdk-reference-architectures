import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStacks, testParams } from 'test/helpers';
import { REPLICATION_RULE_ID } from 'lib/stacks/replication-source-stack';

describe('ReplicationSourceStack', () => {
    const { source, destination } = buildStacks();
    const template = Template.fromStack(source);

    test('stacks are in the source and DR regions, source depends on destination', () => {
        expect(source.region).toBe('ap-northeast-1');
        expect(destination.region).toBe('ap-northeast-3');
        expect(source.dependencies).toContain(destination);
    });

    test('source bucket is versioned, SSE-KMS with bucket key, public access blocked', () => {
        template.hasResourceProperties('AWS::S3::Bucket', {
            BucketName: { 'Fn::Join': ['', ['example-test-s3repl-src-', { Ref: 'AWS::AccountId' }, '-ap-northeast-1']] },
            VersioningConfiguration: { Status: 'Enabled' },
            BucketEncryption: {
                ServerSideEncryptionConfiguration: [
                    Match.objectLike({ BucketKeyEnabled: true, ServerSideEncryptionByDefault: Match.objectLike({ SSEAlgorithm: 'aws:kms' }) }),
                ],
            },
            PublicAccessBlockConfiguration: {
                BlockPublicAcls: true,
                BlockPublicPolicy: true,
                IgnorePublicAcls: true,
                RestrictPublicBuckets: true,
            },
        });
    });

    test('replication rule: RTC, metrics, delete markers, SSE-KMS replica key by alias', () => {
        template.hasResourceProperties('AWS::S3::Bucket', {
            ReplicationConfiguration: {
                Role: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ReplicationRole'), 'Arn'] },
                Rules: [
                    Match.objectLike({
                        Id: REPLICATION_RULE_ID,
                        // S3 rejects a rule without Priority, although CDK omits it for a single rule.
                        Priority: 1,
                        Status: 'Enabled',
                        DeleteMarkerReplication: { Status: 'Enabled' },
                        SourceSelectionCriteria: { SseKmsEncryptedObjects: { Status: 'Enabled' } },
                        Destination: {
                            Bucket: {
                                'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':s3:::example-test-s3repl-dst-', { Ref: 'AWS::AccountId' }, '-ap-northeast-3']],
                            },
                            EncryptionConfiguration: {
                                ReplicaKmsKeyID: {
                                    'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':kms:ap-northeast-3:123456789012:alias/example-test-s3-replica']],
                                },
                            },
                            ReplicationTime: { Status: 'Enabled', Time: { Minutes: 15 } },
                            Metrics: { Status: 'Enabled', EventThreshold: { Minutes: 15 } },
                        },
                    }),
                ],
            },
        });
    });

    test('without RTC the metrics stay enabled without an event threshold', () => {
        const t = Template.fromStack(buildStacks(testParams((p) => ({ ...p, enableReplicationTimeControl: false, replicateDeleteMarkers: false }))).source);
        t.hasResourceProperties('AWS::S3::Bucket', {
            ReplicationConfiguration: {
                Rules: [
                    Match.objectLike({
                        DeleteMarkerReplication: { Status: 'Disabled' },
                        Destination: Match.objectLike({ ReplicationTime: Match.absent(), Metrics: { Status: 'Enabled' } }),
                    }),
                ],
            },
        });
    });

    test('lifecycle rules: Intelligent-Tiering, noncurrent Glacier IR + expiration, MPU abort, delete marker cleanup', () => {
        template.hasResourceProperties('AWS::S3::Bucket', {
            LifecycleConfiguration: {
                Rules: [
                    { Id: 'current-to-intelligent-tiering', Status: 'Enabled', Transitions: [{ StorageClass: 'INTELLIGENT_TIERING', TransitionInDays: 30 }] },
                    {
                        Id: 'noncurrent-to-glacier-ir-then-expire',
                        Status: 'Enabled',
                        NoncurrentVersionTransitions: [{ StorageClass: 'GLACIER_IR', TransitionInDays: 30 }],
                        NoncurrentVersionExpiration: { NoncurrentDays: 120, NewerNoncurrentVersions: 3 },
                    },
                    { Id: 'abort-incomplete-multipart-upload', Status: 'Enabled', AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } },
                    { Id: 'remove-expired-delete-markers', Status: 'Enabled', ExpiredObjectDeleteMarker: true },
                ],
            },
        });
    });

    test('replication role encrypts replicas only via the alias in the DR region', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                // arrayWith keeps the order of the statements
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: 'DestinationReplicate', Action: ['s3:ReplicateObject', 's3:ReplicateDelete', 's3:ReplicateTags'] }),
                    Match.objectLike({ Sid: 'DecryptSourceObjects', Action: 'kms:Decrypt' }),
                    Match.objectLike({
                        Sid: 'EncryptReplicas',
                        Action: ['kms:Encrypt', 'kms:GenerateDataKey'],
                        Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':kms:ap-northeast-3:123456789012:key/*']] },
                        Condition: Match.objectLike({
                            StringEquals: { 'kms:ViaService': 's3.ap-northeast-3.amazonaws.com' },
                            'ForAnyValue:StringEquals': { 'kms:ResourceAliases': 'alias/example-test-s3-replica' },
                        }),
                    }),
                ]),
            },
        });
    });

    test('an explicit replica key ARN is used as is, without the alias condition', () => {
        const keyArn = 'arn:aws:kms:ap-northeast-3:123456789012:key/11111111-2222-3333-4444-555555555555';
        const t = Template.fromStack(buildStacks(testParams((p) => ({ ...p, replicaKmsKeyArn: keyArn }))).source);
        t.hasResourceProperties('AWS::S3::Bucket', {
            ReplicationConfiguration: {
                Rules: [Match.objectLike({ Destination: Match.objectLike({ EncryptionConfiguration: { ReplicaKmsKeyID: keyArn } }) })],
            },
        });
        t.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Sid: 'EncryptReplicas',
                        Resource: keyArn,
                        Condition: Match.not(Match.objectLike({ 'ForAnyValue:StringEquals': Match.anyValue() })),
                    }),
                ]),
            },
        });
    });

    test('Object Lock on the replica adds retention / legal hold read permissions', () => {
        const t = Template.fromStack(buildStacks(testParams((p) => ({ ...p, replicaObjectLock: { mode: 'GOVERNANCE', retentionDays: 30 } }))).source);
        t.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: 'SourceObjectVersions', Action: Match.arrayWith(['s3:GetObjectRetention', 's3:GetObjectLegalHold']) }),
                ]),
            },
        });
    });

    test('replication alarms watch ReplicationLatency and OperationsFailedReplication of the rule', () => {
        const dimensions = Match.arrayWith([{ Name: 'RuleId', Value: REPLICATION_RULE_ID }]);
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            Namespace: 'AWS/S3',
            MetricName: 'ReplicationLatency',
            Statistic: 'Maximum',
            Threshold: 900,
            EvaluationPeriods: 2,
            ComparisonOperator: 'GreaterThanThreshold',
            TreatMissingData: 'notBreaching',
            Dimensions: dimensions,
        });
        template.hasResourceProperties('AWS::CloudWatch::Alarm', {
            Namespace: 'AWS/S3',
            MetricName: 'OperationsFailedReplication',
            Statistic: 'Sum',
            Threshold: 1,
            ComparisonOperator: 'GreaterThanOrEqualToThreshold',
            AlarmActions: [{ Ref: Match.stringLikeRegexp('Topic') }],
        });
        template.resourceCountIs('AWS::SNS::Subscription', 1);
    });

    test('same source and destination region is rejected', () => {
        expect(() => buildStacks(testParams((p) => ({ ...p, destinationRegion: 'ap-northeast-1' })))).toThrow(/must differ/);
    });
});
