import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStacks, testParams } from 'test/helpers';

describe('ReplicationDestinationStack', () => {
    const template = Template.fromStack(buildStacks().destination);

    test('replica key has the deterministic alias the source stack uses', () => {
        template.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
        template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/example-test-s3-replica' });
    });

    test('destination bucket is versioned, SSE-KMS with the replica key, no Object Lock by default', () => {
        template.hasResourceProperties('AWS::S3::Bucket', {
            BucketName: { 'Fn::Join': ['', ['example-test-s3repl-dst-', { Ref: 'AWS::AccountId' }, '-ap-northeast-3']] },
            VersioningConfiguration: { Status: 'Enabled' },
            BucketEncryption: {
                ServerSideEncryptionConfiguration: [
                    {
                        BucketKeyEnabled: true,
                        ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ReplicaKey'), 'Arn'] } },
                    },
                ],
            },
            ObjectLockEnabled: Match.absent(),
        });
    });

    test('destination has its own lifecycle (lifecycle actions are not replicated)', () => {
        template.hasResourceProperties('AWS::S3::Bucket', {
            LifecycleConfiguration: {
                Rules: [
                    { Id: 'replicas-to-glacier-ir', Status: 'Enabled', Transitions: [{ StorageClass: 'GLACIER_IR', TransitionInDays: 30 }] },
                    { Id: 'expire-noncurrent-replicas', Status: 'Enabled', NoncurrentVersionExpiration: { NoncurrentDays: 120 } },
                    { Id: 'abort-incomplete-multipart-upload', Status: 'Enabled', AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } },
                    { Id: 'remove-expired-delete-markers', Status: 'Enabled', ExpiredObjectDeleteMarker: true },
                ],
            },
        });
    });

    test('Object Lock: default retention set and the bucket is retained (no auto-delete)', () => {
        const t = Template.fromStack(buildStacks(testParams((p) => ({ ...p, replicaObjectLock: { mode: 'COMPLIANCE', retentionDays: 30 } }))).destination);
        t.hasResource('AWS::S3::Bucket', {
            DeletionPolicy: 'Retain',
            Properties: Match.objectLike({
                ObjectLockEnabled: true,
                ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled', Rule: { DefaultRetention: { Mode: 'COMPLIANCE', Days: 30 } } },
            }),
        });
        t.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
    });
});
