import { Match } from 'aws-cdk-lib/assertions';
import { buildStage, memberTemplate, stackSetProperties } from 'test/helpers/stage';
import { cloudWatchLogsOnlyParams, s3OnlyParams, testCloudWatchLogs, testParams } from 'test/parameters';

const POLICY_NAME = { 'Fn::Join': ['', ['example-test-ssm-session-logs-', { Ref: 'AWS::Region' }]] };

describe('Stage', () => {
  test('stacks go to the right account, destinations before the StackSet', () => {
    const { organizationSetupStack, logArchiveStack, distributionStack } = buildStage();
    expect(organizationSetupStack?.account).toBe('111111111111');
    expect(logArchiveStack.account).toBe('222222222222');
    expect(distributionStack.account).toBe('111111111111');
    expect(logArchiveStack.dependencies).toContain(organizationSetupStack);
    expect(distributionStack.dependencies).toContain(logArchiveStack);
  });

  test('no organization setup stack without a service-linked role to create', () => {
    expect(buildStage(s3OnlyParams).organizationSetupStack).toBeUndefined();
    const cloudWatchLogs = { ...testCloudWatchLogs, createManagementServiceLinkedRole: false };
    expect(buildStage({ ...testParams, cloudWatchLogs }).organizationSetupStack).toBeUndefined();
  });
});

describe('StackSet', () => {
  test('is service-managed and stops at the first failure', () => {
    expect(stackSetProperties(buildStage())).toMatchObject({
      PermissionModel: 'SERVICE_MANAGED',
      Capabilities: ['CAPABILITY_NAMED_IAM'],
      AutoDeployment: { Enabled: true, RetainStacksOnAccountRemoval: false },
      OperationPreferences: { FailureToleranceCount: 0 },
    });
  });

  test('leaves the Log Archive account out when it owns the central log group', () => {
    expect(stackSetProperties(buildStage()).StackInstancesGroup).toEqual([
      {
        DeploymentTargets: { OrganizationalUnitIds: ['r-abcd'], Accounts: ['222222222222'], AccountFilterType: 'DIFFERENCE' },
        Regions: ['ap-northeast-1'],
      },
    ]);
  });

  test('covers the whole OU with S3 only', () => {
    expect(stackSetProperties(buildStage(s3OnlyParams)).StackInstancesGroup[0].DeploymentTargets).toEqual({ OrganizationalUnitIds: ['r-abcd'] });
  });

  test('can be limited to selected accounts', () => {
    const targets = { ...testParams.targets, accountIds: ['333333333333'], autoDeployment: false };
    const properties = stackSetProperties(buildStage({ ...testParams, targets }));
    expect(properties.AutoDeployment).toEqual({ Enabled: false });
    expect(properties.StackInstancesGroup[0].DeploymentTargets).toEqual({
      OrganizationalUnitIds: ['r-abcd'],
      Accounts: ['333333333333'],
      AccountFilterType: 'INTERSECTION',
    });
  });
});

describe('Member account template', () => {
  test('needs no CDK bootstrap', () => {
    const json = memberTemplate(buildStage()).toJSON();
    expect(json.Parameters).toBeUndefined();
    expect(json.Rules).toBeUndefined();
  });

  test('does not touch the output directory of the CDK CLI', () => {
    const before = process.env.CDK_OUTDIR;
    process.env.CDK_OUTDIR = '/nonexistent/cdk.out';
    try {
      const { renderMemberTemplate } = jest.requireActual('lib/render-member-template');
      expect(() => renderMemberTemplate({ policyNamePrefix: 'x', session: testParams.session, bucketName: 'b' })).not.toThrow();
    } finally {
      if (before === undefined) delete process.env.CDK_OUTDIR;
      else process.env.CDK_OUTDIR = before;
    }
  });

  test('preferences point to both destinations, with a prefix per account and Region', () => {
    const template = memberTemplate(buildStage());
    const [logGroupId] = Object.keys(template.findResources('AWS::Logs::LogGroup'));
    template.hasResource('AWS::SSM::Document', {
      Properties: {
        Name: 'SSM-SessionManagerRunShell',
        DocumentType: 'Session',
        UpdateMethod: 'NewVersion',
        Content: {
          sessionType: 'Standard_Stream',
          inputs: Match.objectLike({
            s3BucketName: 'example-test-ssm-session-logs-222222222222',
            s3KeyPrefix: { 'Fn::Join': ['', [{ Ref: 'AWS::AccountId' }, '/', { Ref: 'AWS::Region' }]] },
            s3EncryptionEnabled: true,
            cloudWatchLogGroupName: '/ssm/session-logs',
            cloudWatchEncryptionEnabled: false,
            idleSessionTimeout: '20',
            maxSessionDuration: '60',
          }),
        },
      },
      DependsOn: [logGroupId],
    });
    template.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/ssm/session-logs', RetentionInDays: 90 });
  });

  test('S3 only: no log group and no logs permissions', () => {
    const template = memberTemplate(buildStage(s3OnlyParams));
    template.resourceCountIs('AWS::Logs::LogGroup', 0);
    template.hasResourceProperties('AWS::SSM::Document', { Content: { inputs: Match.objectLike({ cloudWatchLogGroupName: '' }) } });
    template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: POLICY_NAME,
      PolicyDocument: {
        Statement: [
          Match.objectLike({ Sid: 'UploadSessionLogs', Action: ['s3:PutObject', 's3:PutObjectAcl'] }),
          Match.objectLike({ Sid: 'CheckBucketEncryption', Action: 's3:GetEncryptionConfiguration' }),
        ],
      },
    });
  });

  test('CloudWatch Logs only: no S3 settings and no S3 permissions', () => {
    const template = memberTemplate(buildStage(cloudWatchLogsOnlyParams));
    template.hasResourceProperties('AWS::SSM::Document', { Content: { inputs: Match.objectLike({ s3BucketName: '', s3KeyPrefix: '' }) } });
    template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      PolicyDocument: {
        Statement: [
          Match.objectLike({ Sid: 'WriteSessionLogs', Action: ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'] }),
          Match.objectLike({ Sid: 'FindLogGroup', Action: 'logs:DescribeLogGroups' }),
        ],
      },
    });
  });

  test('the instance policy writes only under the prefix of its own account and Region', () => {
    memberTemplate(buildStage()).hasResourceProperties('AWS::IAM::ManagedPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'UploadSessionLogs',
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':s3:::example-test-ssm-session-logs-222222222222/',
                  { Ref: 'AWS::AccountId' },
                  '/',
                  { Ref: 'AWS::Region' },
                  '/*',
                ],
              ],
            },
          }),
        ]),
      },
    });
  });
});
