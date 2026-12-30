import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStage } from 'test/helpers/stage';
import { cloudWatchLogsOnlyParams, s3OnlyParams, testCloudWatchLogs, testParams } from 'test/parameters';

const BUCKET = 'example-test-ssm-session-logs-222222222222';

describe('LogArchiveStack: S3 delivery', () => {
  const template = Template.fromStack(buildStage(s3OnlyParams).logArchiveStack);

  test('bucket is private, encrypted, versioned and owned by the Log Archive account', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: BUCKET,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
      VersioningConfiguration: { Status: 'Enabled' },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
      LifecycleConfiguration: {
        Rules: [Match.objectLike({ ExpirationInDays: 1095, NoncurrentVersionExpiration: { NoncurrentDays: 1095 } })],
      },
    });
  });

  test('an account can write only under its own prefix, and only from the organization', () => {
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          {
            Sid: 'AllowOrgWriteOwnPrefix',
            Effect: 'Allow',
            Principal: { AWS: '*' },
            Action: ['s3:PutObject', 's3:PutObjectAcl'],
            Resource: { 'Fn::Join': ['', [Match.anyValue(), '/${aws:PrincipalAccount}/*']] },
            Condition: { StringEquals: { 'aws:PrincipalOrgID': 'o-exampleorg1' } },
          },
        ]),
      },
    });
  });

  test('every statement open to all principals is limited to the organization or is a Deny', () => {
    const statements = Object.values(template.findResources('AWS::S3::BucketPolicy')).flatMap((p) => p.Properties.PolicyDocument.Statement);
    const open = statements.filter((s) => s.Effect === 'Allow' && s.Principal.AWS === '*');
    expect(open).toHaveLength(2);
    for (const statement of open) {
      expect(statement.Condition.StringEquals['aws:PrincipalOrgID']).toBe('o-exampleorg1');
    }
  });

  test('principalOrgPaths narrows the policy and keeps the organization condition', () => {
    const principalOrgPaths = ['o-exampleorg1/r-abcd/ou-abcd-12345678/*'];
    const narrowed = Template.fromStack(buildStage({ ...s3OnlyParams, s3: { expirationDays: 1095, principalOrgPaths } }).logArchiveStack);
    narrowed.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowOrgWriteOwnPrefix',
            Condition: {
              StringEquals: { 'aws:PrincipalOrgID': 'o-exampleorg1' },
              'ForAnyValue:StringLike': { 'aws:PrincipalOrgPaths': principalOrgPaths },
            },
          }),
        ]),
      },
    });
  });

  test('buckets are retained when auto delete is off', () => {
    const retained = Template.fromStack(buildStage(s3OnlyParams, false).logArchiveStack);
    retained.allResources('AWS::S3::Bucket', { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
    retained.resourceCountIs('Custom::S3AutoDeleteObjects', 0);
  });

  test('no CloudWatch Logs resources', () => {
    template.resourceCountIs('AWS::ObservabilityAdmin::OrganizationCentralizationRule', 0);
    template.resourceCountIs('AWS::Logs::LogGroup', 0);
    template.resourceCountIs('AWS::IAM::ServiceLinkedRole', 0);
  });
});

describe('LogArchiveStack: CloudWatch Logs delivery', () => {
  const template = Template.fromStack(buildStage(cloudWatchLogsOnlyParams).logArchiveStack);

  test('the rule copies only the session log group to this account', () => {
    template.hasResourceProperties('AWS::ObservabilityAdmin::OrganizationCentralizationRule', {
      RuleName: 'example-test-ssm-session-logs',
      Rule: {
        Source: {
          Regions: ['ap-northeast-1'],
          Scope: "OrganizationId = 'o-exampleorg1'",
          SourceLogsConfiguration: {
            LogGroupSelectionCriteria: "LogGroupName = '/ssm/session-logs'",
            EncryptedLogGroupStrategy: 'ALLOW',
          },
        },
        Destination: {
          Account: '222222222222',
          Region: 'ap-northeast-1',
          DestinationLogsConfiguration: { LogsEncryptionConfiguration: { EncryptionStrategy: 'AWS_OWNED' } },
        },
      },
    });
  });

  test('the central log group has a retention period and exists before the rule', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/ssm/session-logs', RetentionInDays: 1096 });
    const [logGroupId] = Object.keys(template.findResources('AWS::Logs::LogGroup'));
    const [roleId] = Object.keys(template.findResources('AWS::IAM::ServiceLinkedRole'));
    template.hasResource('AWS::ObservabilityAdmin::OrganizationCentralizationRule', {
      DependsOn: Match.arrayWith([logGroupId, roleId].sort()),
    });
  });

  test('the service-linked role survives the stack', () => {
    template.hasResource('AWS::IAM::ServiceLinkedRole', {
      Properties: { AWSServiceName: 'logs-centralization.observabilityadmin.amazonaws.com' },
      DeletionPolicy: 'Retain',
    });
  });

  test('the service-linked role can be left out', () => {
    const cloudWatchLogs = { ...testCloudWatchLogs, createCentralizationServiceLinkedRole: false };
    Template.fromStack(buildStage({ ...testParams, cloudWatchLogs }).logArchiveStack).resourceCountIs('AWS::IAM::ServiceLinkedRole', 0);
  });

  test('no bucket', () => {
    template.resourceCountIs('AWS::S3::Bucket', 0);
  });
});
