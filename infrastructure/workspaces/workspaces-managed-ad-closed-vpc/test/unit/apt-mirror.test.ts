/* eslint-disable @typescript-eslint/no-explicit-any */
import { Match, Template } from 'aws-cdk-lib/assertions';
import { aptMirrorEnabled, buildStage, requireAptMirror, templates } from '../helpers/stage';
import { buildAptlyFilter, SYNC_AMI_PARAMETER } from 'lib/constructs/apt-mirror';
import { referenceAptMirror } from 'parameters/reference-design';

describe('apt mirror: parameter switch', () => {
  test('not created when aptMirror is omitted (default)', () => {
    const stage = buildStage();
    expect(stage.aptMirror).toBeUndefined();
    expect(Object.keys(templates(stage))).not.toContain('aptMirror');
  });

  test('not created when aptMirror.enabled is false', () => {
    const stage = buildStage({
      overrides: { aptMirror: { ...referenceAptMirror, enabled: false } },
    });
    expect(stage.aptMirror).toBeUndefined();
  });

  test('reference and dev defaults keep it disabled', () => {
    expect(referenceAptMirror.enabled).toBe(false);
  });

  test('disabled stage does not export the gateway endpoint from the network stack', () => {
    const network = Template.fromStack(buildStage().network).toJSON();
    expect(JSON.stringify(network.Outputs ?? {})).not.toContain('S3GatewayEndpoint');
  });
});

describe('apt mirror: enabled', () => {
  const stage = buildStage({ overrides: aptMirrorEnabled });
  const t = Template.fromStack(requireAptMirror(stage));

  test('stack name', () => {
    expect(requireAptMirror(stage).stackName).toBe('test-test-ws-apt-mirror');
  });

  test('repository bucket: SSE-S3, versioned, all Block Public Access settings on', () => {
    t.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      },
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LoggingConfiguration: Match.objectLike({ LogFilePrefix: 's3-access/' }),
    });
  });

  test('anonymous read is allowed only through the closed VPC S3 gateway endpoint', () => {
    const policies = t.findResources('AWS::S3::BucketPolicy');
    const statements = Object.values(policies).flatMap(
      (p: any) => p.Properties.PolicyDocument.Statement
    );
    const anonymous = statements.filter(
      (s: any) => s.Effect === 'Allow' && s.Principal?.AWS === '*'
    );
    expect(anonymous.map((s: any) => s.Action).sort()).toEqual(['s3:GetObject', 's3:ListBucket']);
    for (const statement of anonymous) {
      // Cross-stack reference to the network stack's S3 gateway endpoint.
      expect(JSON.stringify(statement.Condition.StringEquals['aws:SourceVpce'])).toContain(
        'ClosedVpcS3GatewayEndpoint'
      );
    }
  });

  test('sync VPC has one public subnet, an internet gateway and no NAT', () => {
    t.resourceCountIs('AWS::EC2::VPC', 1);
    t.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: referenceAptMirror.syncVpcCidr });
    t.resourceCountIs('AWS::EC2::Subnet', 1);
    t.resourceCountIs('AWS::EC2::InternetGateway', 1);
    t.resourceCountIs('AWS::EC2::NatGateway', 0);
    t.resourceCountIs('AWS::EC2::FlowLog', 1);
  });

  test('sync security group: no inbound, HTTP/HTTPS outbound only', () => {
    t.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupDescription: Match.stringLikeRegexp('apt mirror sync'),
      SecurityGroupEgress: [
        Match.objectLike({ FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' }),
        Match.objectLike({ FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0' }),
      ],
    });
    const sg = Object.values(
      t.findResources('AWS::EC2::SecurityGroup', {
        Properties: { GroupDescription: Match.stringLikeRegexp('apt mirror sync') },
      })
    )[0] as any;
    expect(sg.Properties.SecurityGroupIngress).toBeUndefined();
  });

  test('launch template: latest Ubuntu AMI at launch, IMDSv2, terminate on shutdown, Spot, encrypted gp3', () => {
    t.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateName: 'test-test-apt-mirror-sync',
      LaunchTemplateData: Match.objectLike({
        ImageId: `resolve:ssm:${SYNC_AMI_PARAMETER}`,
        InstanceType: 't3.medium',
        InstanceInitiatedShutdownBehavior: 'terminate',
        MetadataOptions: Match.objectLike({ HttpTokens: 'required' }),
        InstanceMarketOptions: {
          MarketType: 'spot',
          SpotOptions: { InstanceInterruptionBehavior: 'terminate', SpotInstanceType: 'one-time' },
        },
        BlockDeviceMappings: [
          {
            DeviceName: '/dev/sda1',
            Ebs: { DeleteOnTermination: true, Encrypted: true, VolumeSize: 50, VolumeType: 'gp3' },
          },
        ],
      }),
    });
  });

  test('on-demand when useSpot is false', () => {
    const onDemand = buildStage({
      overrides: { aptMirror: { ...referenceAptMirror, enabled: true, useSpot: false } },
    });
    const lt = Object.values(
      Template.fromStack(requireAptMirror(onDemand)).findResources('AWS::EC2::LaunchTemplate')
    )[0] as any;
    expect(lt.Properties.LaunchTemplateData.InstanceMarketOptions).toBeUndefined();
  });

  test('user data carries the filter, pockets source and the sync script', () => {
    const lt = Object.values(t.findResources('AWS::EC2::LaunchTemplate'))[0] as any;
    const userData = JSON.stringify(lt.Properties.LaunchTemplateData.UserData);
    expect(userData).toContain("export RELEASE='noble'");
    expect(userData).toContain("export COMPONENTS='main,universe'");
    expect(userData).toContain('Priority (required) | Priority (important) | Priority (standard)');
    expect(userData).toContain('ubuntu-wsl');
    expect(userData).toContain('ap publish snapshot');
  });

  test('schedule runs RunInstances with the launch template in the sync subnet', () => {
    t.hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: 'test-test-apt-mirror-sync',
      ScheduleExpression: referenceAptMirror.scheduleExpression,
      ScheduleExpressionTimezone: 'Asia/Tokyo',
      Target: Match.objectLike({
        Arn: { 'Fn::Join': ['', Match.arrayWith([':scheduler:::aws-sdk:ec2:runInstances'])] },
        Input: Match.anyValue(),
      }),
    });
    const schedule = Object.values(t.findResources('AWS::Scheduler::Schedule'))[0] as any;
    const input = JSON.stringify(schedule.Properties.Target.Input);
    expect(input).toContain('LaunchTemplateId');
    expect(input).toContain('$Latest');
    expect(input).toContain('SubnetId');
  });

  test('scheduler role may pass only the sync role to EC2', () => {
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as any[];
    const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    const passRole = statements.find((s: any) => s.Action === 'iam:PassRole');
    expect(passRole.Condition).toEqual({
      StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' },
    });
    expect(passRole.Resource['Fn::GetAtt'][0]).toMatch(/SyncRole/);
    const ssm = statements.find((s: any) => s.Action === 'ssm:GetParameters');
    expect(JSON.stringify(ssm.Resource)).toContain(SYNC_AMI_PARAMETER);
  });

  test('signing key secret is readable and writable by the sync role', () => {
    t.resourceCountIs('AWS::SecretsManager::Secret', 1);
    const policies = Object.values(t.findResources('AWS::IAM::Policy')) as any[];
    const actions = policies.flatMap((p) =>
      p.Properties.PolicyDocument.Statement.flatMap((s: any) =>
        Array.isArray(s.Action) ? s.Action : [s.Action]
      )
    );
    expect(actions).toEqual(
      expect.arrayContaining(['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'])
    );
  });

  test('outputs the repository URL', () => {
    t.hasOutput('RepositoryUrl', {
      Value: {
        'Fn::Join': ['', Match.arrayWith([Match.stringLikeRegexp('/ubuntu$')])],
      },
    });
  });
});

describe('apt mirror: filter', () => {
  test('priorities and packages are joined with |', () => {
    expect(buildAptlyFilter({ priorities: ['required'], packages: ['git', 'g++'] })).toBe(
      'Priority (required) | git | g++'
    );
  });

  test('rejects an empty filter', () => {
    expect(() => buildAptlyFilter({ priorities: [], packages: [] })).toThrow(/nothing would be/);
  });

  test.each(['Git', 'git curl', "git'", 'a'])('rejects invalid package name %p', (name) => {
    expect(() => buildAptlyFilter({ priorities: [], packages: [name] })).toThrow(/invalid package/);
  });
});
