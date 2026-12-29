import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

/** Resources of a template, as returned by `findResources`. */
type Resources = Record<string, { Properties: Record<string, unknown> }>;

describe('Ec2SsmSessionManagerStack', () => {
    const template = Template.fromStack(buildStack());

    test('the VPC has only isolated subnets: no internet gateway and no NAT gateway', () => {
        template.resourceCountIs('AWS::EC2::InternetGateway', 0);
        template.resourceCountIs('AWS::EC2::NatGateway', 0);
        template.resourceCountIs('AWS::EC2::Subnet', 1);
        template.hasResourceProperties('AWS::EC2::Subnet', { MapPublicIpOnLaunch: false });
        template.resourceCountIs('AWS::EC2::FlowLog', 1);
    });

    test('the instance is ARM, IMDSv2-only, keyless, without public IP, with an encrypted gp3 root volume', () => {
        template.hasResourceProperties('AWS::EC2::Instance', {
            InstanceType: 't4g.nano',
            ImageId: { Ref: Match.stringLikeRegexp('al2023amikernel.*arm64') },
            KeyName: Match.absent(),
            // associatePublicIpAddress moves the subnet and security group into an explicit primary ENI
            NetworkInterfaces: [Match.objectLike({ DeviceIndex: '0', AssociatePublicIpAddress: false })],
            BlockDeviceMappings: [
                { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', Encrypted: true, DeleteOnTermination: true } },
            ],
        });
        // requireImdsv2 is applied through a launch template
        template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
            LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required' } },
        });
    });

    test('the instance security group has no inbound rule and only HTTPS egress', () => {
        const groups = template.findResources('AWS::EC2::SecurityGroup', {
            Properties: { GroupName: 'example-test-ssm-instance-sg' },
        }) as Resources;
        const [sg] = Object.values(groups);
        expect(sg.Properties.SecurityGroupIngress).toBeUndefined();
        expect(sg.Properties.SecurityGroupEgress).toEqual([
            expect.objectContaining({ CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 443, ToPort: 443 }),
        ]);
        // The only standalone ingress rule is endpoint <- instance on 443
        const ingress = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress') as Resources);
        expect(ingress).toHaveLength(1);
        expect(ingress[0].Properties).toMatchObject({ FromPort: 443, ToPort: 443, IpProtocol: 'tcp' });
    });

    test('interface endpoints for ssm, ssmmessages, ec2messages, logs and kms with private DNS, plus the S3 gateway endpoint', () => {
        const endpoints = Object.values(template.findResources('AWS::EC2::VPCEndpoint') as Resources);
        const names = endpoints.map((e) => JSON.stringify(e.Properties.ServiceName));
        for (const service of ['.ssm"', '.ssmmessages"', '.ec2messages"', '.logs"', '.kms"']) {
            expect(names.some((n) => n.includes(service))).toBe(true);
        }
        const interfaces = endpoints.filter((e) => e.Properties.VpcEndpointType === 'Interface');
        expect(interfaces).toHaveLength(5);
        interfaces.forEach((e) => expect(e.Properties.PrivateDnsEnabled).toBe(true));
        template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
            VpcEndpointType: 'Gateway',
            ServiceName: Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith(['.s3'])]) }),
        });
    });

    test('without session data encryption, there is no KMS endpoint and no kmsKeyId', () => {
        const t = Template.fromStack(buildStack(testParams((p) => ({ ...p, session: { ...p.session, encryptSessionData: false } }))));
        const interfaces = Object.values(t.findResources('AWS::EC2::VPCEndpoint', { Properties: { VpcEndpointType: 'Interface' } }));
        expect(interfaces).toHaveLength(4);
        t.hasResourceProperties('AWS::SSM::Document', { Content: { inputs: { kmsKeyId: '' } } });
    });

    test('the role has only AmazonSSMManagedInstanceCore as managed policy, plus scoped session log permissions', () => {
        template.hasResourceProperties('AWS::IAM::Role', {
            RoleName: 'example-test-ssm-instance-role',
            ManagedPolicyArns: [{ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::aws:policy/AmazonSSMManagedInstanceCore']] }],
        });
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Sid: 'WriteSessionLogs',
                        Action: ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
                    }),
                    Match.objectLike({ Action: 'kms:Decrypt' }),
                ]),
            },
        });
    });

    test('the session log group is encrypted with the customer managed key', () => {
        template.hasResourceProperties('AWS::Logs::LogGroup', {
            LogGroupName: '/ssm/session-manager/example-test',
            RetentionInDays: 90,
            KmsKeyId: { 'Fn::GetAtt': [Match.stringLikeRegexp('SessionKey'), 'Arn'] },
        });
        template.hasResourceProperties('AWS::KMS::Key', {
            EnableKeyRotation: true,
            KeyPolicy: {
                Statement: Match.arrayWith([
                    Match.objectLike({ Sid: 'AllowCloudWatchLogs', Principal: { Service: 'logs.ap-northeast-1.amazonaws.com' } }),
                ]),
            },
        });
    });

    test('the preferences document streams encrypted logs to CloudWatch and sets the idle timeout', () => {
        template.hasResourceProperties('AWS::SSM::Document', {
            Name: 'SSM-SessionManagerRunShell',
            DocumentType: 'Session',
            Content: {
                sessionType: 'Standard_Stream',
                inputs: Match.objectLike({
                    cloudWatchLogGroupName: { Ref: Match.stringLikeRegexp('SessionLogGroup') },
                    cloudWatchEncryptionEnabled: true,
                    cloudWatchStreamingEnabled: true,
                    kmsKeyId: { Ref: Match.stringLikeRegexp('SessionKey') },
                    idleSessionTimeout: '20',
                    maxSessionDuration: '60',
                    runAsEnabled: false,
                }),
            },
        });
    });

    test('the preferences document can be left out when it already exists', () => {
        const t = Template.fromStack(buildStack(testParams((p) => ({ ...p, session: { ...p.session, createPreferencesDocument: false } }))));
        t.resourceCountIs('AWS::SSM::Document', 0);
    });

    test('the operator policy limits StartSession to this instance and the two documents, with the document access check', () => {
        template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
            ManagedPolicyName: 'example-test-ssm-session-operator',
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Sid: 'StartSessionOnThisInstance',
                        Action: 'ssm:StartSession',
                        Condition: { BoolIfExists: { 'ssm:SessionDocumentAccessCheck': 'true' } },
                    }),
                ]),
            },
        });
        template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Sid: 'ManageOwnSessions',
                        Action: ['ssm:TerminateSession', 'ssm:ResumeSession'],
                        Condition: { StringEquals: { 'ssm:resourceTag/aws:ssmmessages:session-id': '${aws:userid}' } },
                    }),
                ]),
            },
        });
        template.resourceCountIs('AWS::IAM::User', 0);
        template.resourceCountIs('AWS::IAM::Group', 0);
    });

    test.each([
        ['idle timeout above 60', { idleSessionTimeoutMinutes: 61 }, /idleSessionTimeoutMinutes/],
        ['max duration above 1440', { maxSessionDurationMinutes: 1441 }, /maxSessionDurationMinutes/],
    ])('rejects %s', (_name, override, message) => {
        expect(() => buildStack(testParams((p) => ({ ...p, session: { ...p.session, ...override } })))).toThrow(message);
    });

    test('rejects a non-Graviton instance type', () => {
        expect(() => buildStack(testParams((p) => ({ ...p, instanceType: 't3.micro' })))).toThrow(/Graviton/);
    });
});
