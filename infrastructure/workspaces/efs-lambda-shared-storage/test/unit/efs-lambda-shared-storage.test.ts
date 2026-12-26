import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

describe('EfsLambdaSharedStorageStack', () => {
    const stack = buildStack();
    const template = Template.fromStack(stack);

    describe('Network', () => {
        test('isolated subnets only: no NAT gateway, no internet gateway', () => {
            template.resourceCountIs('AWS::EC2::NatGateway', 0);
            template.resourceCountIs('AWS::EC2::InternetGateway', 0);
            template.resourceCountIs('AWS::EC2::Subnet', 2);
            template.allResourcesProperties('AWS::EC2::Subnet', { MapPublicIpOnLaunch: false });
        });

        test('flow logs record rejected traffic', () => {
            template.hasResourceProperties('AWS::EC2::FlowLog', { TrafficType: 'REJECT', LogDestinationType: 'cloud-watch-logs' });
        });
    });

    describe('File system', () => {
        test('encrypted, elastic throughput, IA lifecycle with transition back, automatic backups', () => {
            template.hasResourceProperties('AWS::EFS::FileSystem', {
                Encrypted: true,
                PerformanceMode: 'generalPurpose',
                ThroughputMode: 'elastic',
                LifecyclePolicies: [{ TransitionToIA: 'AFTER_30_DAYS' }, { TransitionToPrimaryStorageClass: 'AFTER_1_ACCESS' }],
                BackupPolicy: { Status: 'ENABLED' },
            });
        });

        test('file system policy denies non-TLS access', () => {
            template.hasResourceProperties('AWS::EFS::FileSystem', {
                FileSystemPolicy: {
                    Statement: Match.arrayWith([
                        Match.objectLike({
                            Sid: 'DenyUnencryptedTransport',
                            Effect: 'Deny',
                            Principal: { AWS: '*' },
                            Action: '*',
                            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
                        }),
                    ]),
                },
            });
        });

        test('file system policy never allows ClientMount to anonymous clients', () => {
            const fs = Object.values(template.findResources('AWS::EFS::FileSystem'))[0];
            const statements = fs.Properties.FileSystemPolicy.Statement as { Effect: string; Action: string | string[] }[];
            const allowed = statements.filter((s) => s.Effect === 'Allow').flatMap((s) => [s.Action].flat());
            expect(allowed).not.toContain('elasticfilesystem:ClientMount');
            expect(allowed).toEqual(expect.arrayContaining(['elasticfilesystem:ClientWrite']));
        });

        test('one mount target per AZ in the isolated subnets', () => {
            template.resourceCountIs('AWS::EFS::MountTarget', 2);
        });

        test('removal policy follows destroyOnRemoval', () => {
            template.hasResource('AWS::EFS::FileSystem', { DeletionPolicy: 'Delete' });
            const retained = Template.fromStack(
                buildStack(testParams((p) => ({ ...p, fileSystem: { ...p.fileSystem, destroyOnRemoval: false } }))),
            );
            retained.hasResource('AWS::EFS::FileSystem', { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
        });

        test('bursting throughput and no transition back when configured', () => {
            const t = Template.fromStack(
                buildStack(
                    testParams((p) => ({
                        ...p,
                        fileSystem: { ...p.fileSystem, throughputMode: 'bursting', transitionBackOnAccess: false, enableAutomaticBackups: false },
                    })),
                ),
            );
            t.hasResourceProperties('AWS::EFS::FileSystem', {
                ThroughputMode: 'bursting',
                LifecyclePolicies: [{ TransitionToIA: 'AFTER_30_DAYS' }],
                BackupPolicy: Match.absent(),
            });
        });
    });

    describe('Access point', () => {
        test('fixes the POSIX user and creates the root directory with owner and permissions', () => {
            template.hasResourceProperties('AWS::EFS::AccessPoint', {
                PosixUser: { Uid: '1001', Gid: '1001' },
                RootDirectory: {
                    Path: '/lambda',
                    CreationInfo: { OwnerUid: '1001', OwnerGid: '1001', Permissions: '750' },
                },
            });
        });
    });

    describe('Security groups', () => {
        test('the only ingress to the mount targets is NFS 2049 from the Lambda security group', () => {
            const ingress = template.findResources('AWS::EC2::SecurityGroupIngress');
            expect(Object.keys(ingress)).toHaveLength(1);
            const lambdaSgId = stack.resolve(stack.consumer.securityGroup.securityGroupId);
            template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
                IpProtocol: 'tcp',
                FromPort: 2049,
                ToPort: 2049,
                GroupId: stack.resolve(stack.storage.securityGroup.securityGroupId),
                SourceSecurityGroupId: lambdaSgId,
            });
        });

        test('the Lambda security group allows egress only NFS to the file system security group', () => {
            const egress = template.findResources('AWS::EC2::SecurityGroupEgress');
            expect(Object.keys(egress)).toHaveLength(1);
            template.hasResourceProperties('AWS::EC2::SecurityGroupEgress', {
                IpProtocol: 'tcp',
                FromPort: 2049,
                ToPort: 2049,
                GroupId: stack.resolve(stack.consumer.securityGroup.securityGroupId),
                DestinationSecurityGroupId: stack.resolve(stack.storage.securityGroup.securityGroupId),
            });
            template.allResourcesProperties('AWS::EC2::SecurityGroup', {
                SecurityGroupIngress: Match.absent(),
            });
        });
    });

    describe('Lambda consumer', () => {
        test('mounts the access point at /mnt/shared in the isolated subnets', () => {
            template.hasResourceProperties('AWS::Lambda::Function', {
                Runtime: 'python3.14',
                Architectures: ['arm64'],
                FileSystemConfigs: [
                    {
                        Arn: Match.objectLike({ 'Fn::Join': Match.anyValue() }),
                        LocalMountPath: '/mnt/shared',
                    },
                ],
                Environment: { Variables: { MOUNT_PATH: '/mnt/shared' } },
                VpcConfig: { SubnetIds: Match.arrayWith([Match.objectLike({ Ref: Match.stringLikeRegexp('IsolatedSubnet') })]) },
            });
        });

        test('waits for the mount targets before it is created', () => {
            const fn = Object.values(template.findResources('AWS::Lambda::Function'))[0];
            const mountTargets = Object.keys(template.findResources('AWS::EFS::MountTarget'));
            expect(fn.DependsOn).toEqual(expect.arrayContaining(mountTargets));
        });

        test('may mount only through the access point', () => {
            template.hasResourceProperties('AWS::IAM::Policy', {
                PolicyDocument: {
                    Statement: Match.arrayWith([
                        Match.objectLike({
                            Action: 'elasticfilesystem:ClientMount',
                            Effect: 'Allow',
                            Condition: { StringEquals: { 'elasticfilesystem:AccessPointArn': Match.anyValue() } },
                        }),
                        Match.objectLike({ Action: 'elasticfilesystem:ClientWrite', Effect: 'Allow' }),
                    ]),
                },
            });
        });

        test('log group with one-week retention', () => {
            template.hasResourceProperties('AWS::Logs::LogGroup', {
                LogGroupName: '/aws/lambda/example-test-efs-file-consumer',
                RetentionInDays: 7,
            });
        });
    });

    describe('Parameter validation', () => {
        test('rejects an unsupported IA transition', () => {
            expect(() => buildStack(testParams((p) => ({ ...p, fileSystem: { ...p.fileSystem, transitionToIaDays: 45 } })))).toThrow(
                /transitionToIaDays/,
            );
        });

        test('rejects a mount path outside /mnt', () => {
            expect(() => buildStack(testParams((p) => ({ ...p, function: { ...p.function, mountPath: '/data' } })))).toThrow(/mountPath/);
        });

        test('rejects the file system root as the access point path', () => {
            expect(() => buildStack(testParams((p) => ({ ...p, accessPoint: { ...p.accessPoint, path: '/' } })))).toThrow(/accessPoint.path/);
        });

        test('rejects non-octal permissions', () => {
            expect(() => buildStack(testParams((p) => ({ ...p, accessPoint: { ...p.accessPoint, permissions: '789' } })))).toThrow(
                /permissions/,
            );
        });
    });
});
