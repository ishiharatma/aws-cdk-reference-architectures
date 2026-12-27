import * as cdk from 'aws-cdk-lib';
import {
  NagPackSuppression,
  NagSuppressions,
  formatNagFindings,
  nagFindings,
} from '@common/helpers/cdk-nag';
import {
  aptVerificationEnabled,
  buildStage,
  newApp,
  requireAptMirror,
  requireAptVerification,
} from '../helpers/stage';

const lambdaBasicExecution: NagPackSuppression = {
  id: 'AwsSolutions-IAM4',
  reason: "AWSLambdaBasicExecutionRole only grants writing the function's own CloudWatch Logs.",
  appliesTo: [
    'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
  ],
};

describe('CDK Nag AwsSolutions Pack', () => {
  const app = newApp();
  // The optional apt mirror and verification stacks are turned on so they are checked too.
  const stage = buildStage({ app, overrides: aptVerificationEnabled });
  const stacks: cdk.Stack[] = [
    stage.network,
    stage.directory,
    stage.workspaces,
    stage.usageReport,
    requireAptMirror(stage),
    requireAptVerification(stage),
  ];

  // ---------------------------------------------------------------- Directory
  NagSuppressions.addResourceSuppressions(stage.directory.managementInstance.instance, [
    {
      id: 'AwsSolutions-EC28',
      reason:
        'Basic monitoring is enough for a single management instance used for AD administration.',
    },
    {
      id: 'AwsSolutions-EC29',
      reason:
        'The management instance is stateless (AD objects live in Managed AD) and is rebuilt by the bootstrap association.',
    },
  ]);
  NagSuppressions.addResourceSuppressions(
    stage.directory.managementInstance,
    [
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'AmazonSSMManagedInstanceCore is the AWS-maintained minimum for Run Command / Session Manager; no inbound port is opened.',
        appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore'],
      },
    ],
    true
  );
  NagSuppressions.addResourceSuppressions(stage.directory.managedAd.adminSecret, [
    {
      id: 'AwsSolutions-SMG4',
      reason:
        'The Managed AD Admin password cannot be rotated by Secrets Manager without a custom rotation that calls ' +
        'ResetUserPassword; it is a break-glass credential read only by the management instance.',
    },
  ]);
  NagSuppressions.addStackSuppressions(stage.directory, [lambdaBasicExecution]);

  // ---------------------------------------------------------------- WorkSpaces
  NagSuppressions.addResourceSuppressions(
    stage.workspaces.directory,
    [
      lambdaBasicExecution,
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'workspaces_DefaultRole must carry AmazonWorkSpacesServiceAccess / AmazonWorkSpacesSelfServiceAccess as documented by WorkSpaces.',
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonWorkSpacesServiceAccess',
          'Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonWorkSpacesSelfServiceAccess',
        ],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'RegisterWorkspaceDirectory / Modify* / DescribeWorkspaceDirectories and the EC2 / DS calls WorkSpaces makes during ' +
          'registration do not support resource-level permissions.',
        appliesTo: ['Resource::*'],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'CDK Provider framework: invoke permission on specific function versions (<arn>:*).',
        appliesTo: [
          'Resource::<WorkSpacesDirectoryIsCompleteHandler99A4CF35.Arn>:*',
          'Resource::<WorkSpacesDirectoryOnEventHandler5A3BB4F5.Arn>:*',
          'Resource::<WorkSpacesDirectoryProviderframeworkisCompleteC23CBA3B.Arn>:*',
          'Resource::<WorkSpacesDirectoryProviderframeworkonTimeoutD0CE09D8.Arn>:*',
        ],
      },
      {
        id: 'AwsSolutions-L1',
        reason: 'CDK Provider framework functions use the runtime pinned by aws-cdk-lib.',
      },
      {
        id: 'AwsSolutions-SF1',
        reason: 'CDK Provider framework waiter state machine; handler logs are in CloudWatch Logs.',
      },
      {
        id: 'AwsSolutions-SF2',
        reason:
          'CDK Provider framework waiter state machine; X-Ray adds nothing to a polling loop.',
      },
    ],
    true
  );
  NagSuppressions.addResourceSuppressions(
    stage.workspaces.operatorRole,
    [
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'WorkSpaces lifecycle / application / image APIs and the read-only Describe/List calls do not support resource-level ' +
          'permissions for every action; the Deny statements (also Resource *) are what enforce R1/R2.',
        appliesTo: ['Resource::*', 'Action::workspaces:Describe*', 'Action::workspaces:List*'],
      },
    ],
    true
  );

  // ---------------------------------------------------------------- Usage report
  NagSuppressions.addResourceSuppressions(
    stage.usageReport.report,
    [
      lambdaBasicExecution,
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'DescribeWorkspaces / DescribeWorkspacesConnectionStatus do not support resource-level permissions.',
        appliesTo: ['Resource::*'],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'grantPut scoped to the reports/ prefix (s3:Abort* is part of the multipart upload grant).',
        appliesTo: [
          'Action::s3:Abort*',
          'Resource::<UsageReportReportBucket72A2BA24.Arn>/reports/*',
        ],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'grantPublish on a topic encrypted with the imported alias aws/sns adds KMS data-key actions on key/*; the AWS ' +
          'managed key policy already limits use to SNS in this account.',
        appliesTo: [
          'Action::kms:GenerateDataKey*',
          'Resource::arn:aws:kms:ap-northeast-1:123456789012:key/*',
        ],
      },
    ],
    true
  );
  NagSuppressions.addStackSuppressions(stage.usageReport, [
    {
      id: 'AwsSolutions-IAM5',
      reason:
        'EventBridge Scheduler target role: invoke any version of the report function (<arn>:*).',
      appliesTo: ['Resource::<UsageReportFunction81C7C719.Arn>:*'],
    },
  ]);

  // ---------------------------------------------------------------- apt mirror (optional)
  const aptMirror = requireAptMirror(stage).mirror;
  NagSuppressions.addResourceSuppressions(aptMirror.signingKey, [
    {
      id: 'AwsSolutions-SMG4',
      reason:
        'The secret holds the GPG key that signs the apt repository. Rotating it would break every client that pinned ' +
        'the public key with Signed-By, so it is replaced deliberately, not on a schedule.',
    },
  ]);
  NagSuppressions.addResourceSuppressions(
    aptMirror.role,
    [
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'AmazonSSMManagedInstanceCore lets operators open Session Manager on a running sync instance; no inbound port is opened.',
        appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore'],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'aptly publishes the whole repository (dists/ and pool/) to the dedicated repository bucket; grantReadWrite on ' +
          'that bucket only. The log grant is limited to the sync-logs/ prefix.',
        appliesTo: [
          'Action::s3:Abort*',
          'Action::s3:DeleteObject*',
          'Action::s3:GetBucket*',
          'Action::s3:GetObject*',
          'Action::s3:List*',
          'Resource::<AptMirrorRepositoryBucket0BABE828.Arn>/*',
          'Resource::<AptMirrorLogBucket53BD949E.Arn>/sync-logs/*',
        ],
      },
    ],
    true
  );
  NagSuppressions.addStackSuppressions(requireAptMirror(stage), [
    {
      id: 'AwsSolutions-IAM5',
      reason:
        'EventBridge Scheduler role for ec2:RunInstances: the instance, volume, network interface and Spot request IDs ' +
        'do not exist before the launch, and the AMI is resolved from the Canonical SSM parameter at launch. The launch ' +
        'template, subnet and security group are fixed, and iam:PassRole is limited to the sync role.',
      appliesTo: [
        'Resource::arn:aws:ec2:ap-northeast-1:123456789012:instance/*',
        'Resource::arn:aws:ec2:ap-northeast-1:123456789012:volume/*',
        'Resource::arn:aws:ec2:ap-northeast-1:123456789012:network-interface/*',
        'Resource::arn:aws:ec2:ap-northeast-1:123456789012:spot-instances-request/*',
        'Resource::arn:aws:ec2:ap-northeast-1::image/*',
      ],
    },
  ]);

  // ---------------------------------------------------------------- apt verification (optional)
  const verification = requireAptVerification(stage).verification;
  NagSuppressions.addResourceSuppressions(
    [verification.natInstance, verification.linuxInstance, verification.windowsInstance],
    [
      {
        id: 'AwsSolutions-EC28',
        reason:
          'Short-lived verification instances, destroyed with the stack after the check; basic monitoring is enough.',
      },
      {
        id: 'AwsSolutions-EC29',
        reason:
          'Verification instances hold no data and are destroyed with the stack; termination protection would block cdk destroy.',
      },
    ],
    true
  );
  NagSuppressions.addResourceSuppressions(verification.windowsInstance, [
    {
      id: 'AwsSolutions-EC26',
      reason:
        'The root volume is encrypted in the launch template (Encrypted: true); the rule only inspects the instance resource.',
    },
  ]);
  NagSuppressions.addResourceSuppressions([verification.natInstance, verification.linuxInstance], [
    {
      id: 'AwsSolutions-EC26',
      reason:
        'The root volume is encrypted in blockDevices (Encrypted: true). cdk-nag v3 EC26 throws for an instance ' +
        'without a launch template when the stack also holds one (the Windows launch template), and reports the ' +
        'throw as a finding.',
    },
  ]);
  NagSuppressions.addResourceSuppressions(
    [verification.instanceRole, verification.natRole],
    [
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'AmazonSSMManagedInstanceCore is the AWS-maintained minimum for Run Command / Session Manager; no inbound port is opened.',
        appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore'],
      },
    ],
    true
  );

  test.each(stacks.map((stack) => [stack.node.id, stack] as const))(
    '%s: no unacknowledged findings',
    (_name, stack) => {
      expect(formatNagFindings(nagFindings(stack))).toBe('');
    }
  );
});
