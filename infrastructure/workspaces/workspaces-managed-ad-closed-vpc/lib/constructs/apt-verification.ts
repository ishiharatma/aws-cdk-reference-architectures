import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { AptVerificationParams } from 'lib/types';
import { SYNC_AMI_PARAMETER } from 'lib/constructs/apt-mirror';

const SRC = path.join(__dirname, '../../src');
const read = (relative: string): string => fs.readFileSync(path.join(SRC, relative), 'utf8');

/** Instance families with nested virtualization on virtual (non-metal) instances. */
const NESTED_VIRTUALIZATION_FAMILIES =
  /^(m7i|m7i-flex|m8i|m8id|m8i-flex|c7i|c7i-flex|c8i|c8id|c8i-flex|r7i|r7iz|r8i|r8id|r8i-flex|x8i|i7i|i7ie)\./;

/** Public SSM parameters of the verification AMIs. */
export const WINDOWS_AMI_PARAMETER =
  '/aws/service/ami-windows-latest/Windows_Server-2025-English-Full-Base';
export const NAT_AMI_PARAMETER =
  '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64';

/**
 * AMI looked up once at synth time and kept in cdk.context.json (git-ignored).
 *
 * Resolving "latest" on every deploy replaces the instances whenever a new AMI is published, and
 * the closed-network step is a redeploy (the NAT route is removed): a replaced Windows instance
 * would come back without WSL and without a route to reinstall it. Delete the entries from
 * cdk.context.json (`cdk context --reset`) to move to a newer AMI deliberately.
 */
const pinnedImage = (parameterName: string, os: ec2.OperatingSystemType): ec2.IMachineImage =>
  ec2.MachineImage.fromSsmParameter(parameterName, { os, cachedInContext: true });

/** Name of the WSL distribution installed and checked by the SSM documents. */
export const WSL_DISTRIBUTION = 'Ubuntu-24.04';

/** Properties of {@link AptVerification}. */
export interface AptVerificationProps {
  readonly namePrefix: string;
  readonly params: AptVerificationParams;
  readonly removalPolicy: cdk.RemovalPolicy;
}

/**
 * Validate the parameters that cannot be checked by types.
 * Exported for unit tests.
 */
export function validateAptVerificationParams(params: AptVerificationParams): void {
  if (!NESTED_VIRTUALIZATION_FAMILIES.test(params.windowsInstanceType)) {
    throw new Error(
      `aptVerification: ${params.windowsInstanceType} does not support nested virtualization (WSL2 needs it)`
    );
  }
  if (/\.nano$/.test(params.natInstanceType)) {
    throw new Error(
      `aptVerification: ${params.natInstanceType} runs out of memory installing iptables at boot; use 1 GiB or more`
    );
  }
}

/**
 * Bash lines that write the verification scripts to `dir` (quoted heredocs: nothing expands).
 */
function writeScriptsBash(dir: string): string[] {
  return [
    `install -d -m 0755 ${dir}`,
    ...['configure-internal-apt.sh', 'verify-apt.sh'].flatMap((name) => [
      `cat >${dir}/${name} <<'APT_VERIFY_EOF'`,
      read(name === 'verify-apt.sh' ? `verification/${name}` : `wsl/${name}`).trimEnd(),
      'APT_VERIFY_EOF',
    ]),
  ];
}

/**
 * PowerShell lines that write the verification scripts to `dir` with LF line endings.
 */
function writeScriptsPowerShell(dir: string): string[] {
  return [
    `$dir = '${dir}'`,
    'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
    ...['configure-internal-apt.sh', 'verify-apt.sh'].flatMap((name) => [
      "$content = @'",
      read(name === 'verify-apt.sh' ? `verification/${name}` : `wsl/${name}`).trimEnd(),
      "'@",
      `[System.IO.File]::WriteAllText((Join-Path $dir '${name}'), ($content -replace "\`r\`n", "\`n") + "\`n")`,
    ]),
  ];
}

const repositoryUrlParameter = {
  RepositoryUrl: {
    type: 'String',
    description: 'RepositoryUrl output of the apt mirror stack',
    allowedPattern: '^https://[a-z0-9.-]+/[A-Za-z0-9._/-]+$',
  },
};

/**
 * EC2 verification environment for the apt mirror.
 *
 * - **VPC**: a public subnet with a NAT instance and one private subnet. The private subnet's
 *   default route to the NAT instance exists only while `egressEnabled` is true; without it the
 *   subnet has the local route, the S3 gateway endpoint and the SSM interface endpoints only, the
 *   same reachability as the closed VPC.
 * - **Windows Server 2025**: launched from a launch template with nested virtualization enabled,
 *   so Hyper-V (and therefore WSL2) runs inside the instance.
 * - **Ubuntu 24.04**: the same AMI family as the mirror's sync instance.
 * - **SSM documents**: WSL setup, WSL verification and Ubuntu verification.
 */
export class AptVerification extends Construct {
  public readonly vpc: ec2.IVpc;
  public readonly s3GatewayEndpoint: ec2.IGatewayVpcEndpoint;
  public readonly natInstance: ec2.IInstance;
  public readonly windowsLaunchTemplate: ec2.ILaunchTemplate;
  public readonly windowsInstance: ec2.CfnInstance;
  public readonly linuxInstance: ec2.IInstance;
  public readonly instanceRole: iam.IRole;
  public readonly natRole: iam.IRole;
  public readonly wslSetupDocument: ssm.CfnDocument;
  public readonly wslVerifyDocument: ssm.CfnDocument;
  public readonly ubuntuVerifyDocument: ssm.CfnDocument;

  /**
   * Define the resources.
   *
   * @param scope - Parent construct
   * @param id - Construct ID
   * @param props - Construct properties
   */
  constructor(scope: Construct, id: string, props: AptVerificationProps) {
    super(scope, id);

    const { params, namePrefix } = props;
    validateAptVerificationParams(params);

    // ------------------------------------------------------------------
    // VPC: public (NAT instance) + private (verification instances)
    // ------------------------------------------------------------------
    const vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: `${namePrefix}-apt-verify-vpc`,
      ipAddresses: ec2.IpAddresses.cidr(params.vpcCidr),
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 28 },
        // PRIVATE_ISOLATED: CDK adds no default route; the NAT route below is optional.
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 26 },
      ],
      restrictDefaultSecurityGroup: true,
    });
    const flowLogGroup = new logs.LogGroup(this, 'FlowLogGroup', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: props.removalPolicy,
    });
    vpc.addFlowLog('FlowLog', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
      trafficType: ec2.FlowLogTrafficType.ALL,
    });
    const privateSubnet = vpc.isolatedSubnets[0];
    const publicSubnets = { subnetType: ec2.SubnetType.PUBLIC };
    const privateSubnets = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

    // The repository bucket policy allows this endpoint (aws:SourceVpce).
    const s3GatewayEndpoint = vpc.addGatewayEndpoint('S3GatewayEndpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [privateSubnets],
    });
    // Session Manager / Run Command without the NAT route.
    const endpointSecurityGroup = new ec2.SecurityGroup(this, 'EndpointSecurityGroup', {
      vpc,
      description: 'SSM interface endpoints: HTTPS from the verification VPC only',
      allowAllOutbound: false,
    });
    endpointSecurityGroup.addIngressRule(
      ec2.Peer.ipv4(params.vpcCidr),
      ec2.Port.tcp(443),
      'HTTPS from the verification VPC'
    );
    for (const [name, service] of [
      ['Ssm', ec2.InterfaceVpcEndpointAwsService.SSM],
      ['SsmMessages', ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES],
      ['Ec2Messages', ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES],
    ] as const) {
      vpc.addInterfaceEndpoint(`${name}Endpoint`, {
        service,
        subnets: privateSubnets,
        securityGroups: [endpointSecurityGroup],
        privateDnsEnabled: true,
        open: false,
      });
    }

    // ------------------------------------------------------------------
    // NAT instance (Amazon Linux 2023 arm64)
    // ------------------------------------------------------------------
    const natSecurityGroup = new ec2.SecurityGroup(this, 'NatSecurityGroup', {
      vpc,
      description: 'NAT instance: all traffic from the verification VPC',
      allowAllOutbound: true,
    });
    natSecurityGroup.addIngressRule(
      ec2.Peer.ipv4(params.vpcCidr),
      ec2.Port.allTraffic(),
      'Forwarded traffic from the private subnet'
    );
    const natRole = new iam.Role(this, 'NatRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'apt mirror verification NAT instance (Session Manager only)',
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    const natUserData = ec2.UserData.forLinux();
    natUserData.addCommands(
      'set -euxo pipefail',
      'dnf install -y iptables-services',
      'echo "net.ipv4.ip_forward=1" >/etc/sysctl.d/90-nat.conf',
      'sysctl -p /etc/sysctl.d/90-nat.conf',
      'systemctl enable --now iptables',
      'iface="$(ip -o -4 route show to default | awk \'{print $5; exit}\')"',
      'iptables -t nat -A POSTROUTING -o "${iface}" -j MASQUERADE',
      'iptables -F FORWARD',
      'service iptables save'
    );
    const natInstance = new ec2.Instance(this, 'NatInstance', {
      instanceName: `${namePrefix}-apt-verify-nat`,
      vpc,
      vpcSubnets: publicSubnets,
      instanceType: new ec2.InstanceType(params.natInstanceType),
      machineImage: pinnedImage(NAT_AMI_PARAMETER, ec2.OperatingSystemType.LINUX),
      securityGroup: natSecurityGroup,
      sourceDestCheck: false,
      role: natRole,
      userData: natUserData,
      requireImdsv2: true,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(8, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
      ],
    });
    if (params.egressEnabled) {
      new ec2.CfnRoute(this, 'PrivateDefaultRoute', {
        routeTableId: privateSubnet.routeTable.routeTableId,
        destinationCidrBlock: '0.0.0.0/0',
        instanceId: natInstance.instanceId,
      });
    }

    // ------------------------------------------------------------------
    // Verification instances
    // ------------------------------------------------------------------
    const instanceSecurityGroup = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc,
      description: 'Verification instances: no inbound; outbound is limited by the route table',
      allowAllOutbound: true,
    });
    const instanceRole = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'apt mirror verification instances (Run Command / Session Manager)',
      // No S3 permission: apt reads the repository anonymously through the gateway endpoint.
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });

    const windowsLaunchTemplate = new ec2.LaunchTemplate(this, 'WindowsLaunchTemplate', {
      launchTemplateName: `${namePrefix}-apt-verify-windows`,
      machineImage: pinnedImage(WINDOWS_AMI_PARAMETER, ec2.OperatingSystemType.WINDOWS),
      instanceType: new ec2.InstanceType(params.windowsInstanceType),
      securityGroup: instanceSecurityGroup,
      role: instanceRole,
      requireImdsv2: true,
      blockDevices: [
        {
          deviceName: '/dev/sda1',
          volume: ec2.BlockDeviceVolume.ebs(params.windowsVolumeSizeGiB, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
      ],
    });
    // Not in the L2 yet; AWS::EC2::Instance has no such property, hence the launch template.
    (windowsLaunchTemplate.node.defaultChild as ec2.CfnLaunchTemplate).addPropertyOverride(
      'LaunchTemplateData.CpuOptions.NestedVirtualization',
      'enabled'
    );
    const windowsInstance = new ec2.CfnInstance(this, 'WindowsInstance', {
      launchTemplate: {
        launchTemplateId: windowsLaunchTemplate.launchTemplateId,
        version: windowsLaunchTemplate.latestVersionNumber,
      },
      subnetId: privateSubnet.subnetId,
      tags: [{ key: 'Name', value: `${namePrefix}-apt-verify-windows` }],
    });

    const linuxInstance = new ec2.Instance(this, 'UbuntuInstance', {
      instanceName: `${namePrefix}-apt-verify-ubuntu`,
      vpc,
      vpcSubnets: privateSubnets,
      instanceType: new ec2.InstanceType(params.linuxInstanceType),
      // Same Canonical parameter as the sync instance (Ubuntu 24.04 amd64).
      machineImage: pinnedImage(SYNC_AMI_PARAMETER, ec2.OperatingSystemType.LINUX),
      securityGroup: instanceSecurityGroup,
      role: instanceRole,
      requireImdsv2: true,
      blockDevices: [
        {
          deviceName: '/dev/sda1',
          volume: ec2.BlockDeviceVolume.ebs(16, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
          }),
        },
      ],
    });

    // ------------------------------------------------------------------
    // SSM documents
    // ------------------------------------------------------------------
    const document = (
      docId: string,
      name: string,
      description: string,
      content: Record<string, unknown>
    ): ssm.CfnDocument =>
      new ssm.CfnDocument(this, docId, {
        name: `${namePrefix}-${name}`,
        documentType: 'Command',
        documentFormat: 'JSON',
        // A named document is updated by adding a version instead of being replaced.
        updateMethod: 'NewVersion',
        content: { schemaVersion: '2.2', description, ...content },
      });

    const wslSetupDocument = document(
      'WslSetupDocument',
      'apt-verify-wsl-setup',
      `Install WSL2 and ${WSL_DISTRIBUTION} (needs the NAT route; reboots once)`,
      {
        mainSteps: [
          {
            action: 'aws:runPowerShellScript',
            name: 'installWsl',
            precondition: { StringEquals: ['platformType', 'Windows'] },
            inputs: {
              timeoutSeconds: '3600',
              runCommand: [
                ...read('verification/wsl-common.ps1').split('\n'),
                ...read('verification/wsl-setup.ps1').split('\n'),
              ],
            },
          },
        ],
      }
    );

    const wslVerifyDocument = document(
      'WslVerifyDocument',
      'apt-verify-wsl',
      `Point apt in ${WSL_DISTRIBUTION} (WSL2) at the mirror and update packages`,
      {
        parameters: repositoryUrlParameter,
        mainSteps: [
          {
            action: 'aws:runPowerShellScript',
            name: 'verifyWsl',
            precondition: { StringEquals: ['platformType', 'Windows'] },
            inputs: {
              timeoutSeconds: '3600',
              runCommand: [
                ...read('verification/wsl-common.ps1').split('\n'),
                ...writeScriptsPowerShell('C:\\ProgramData\\apt-verify'),
                "$RepositoryUrl = '{{ RepositoryUrl }}'",
                ...read('verification/wsl-verify.ps1').split('\n'),
              ],
            },
          },
        ],
      }
    );

    const ubuntuVerifyDocument = document(
      'UbuntuVerifyDocument',
      'apt-verify-ubuntu',
      'Point apt on Ubuntu (EC2) at the mirror and update packages',
      {
        parameters: repositoryUrlParameter,
        mainSteps: [
          {
            action: 'aws:runShellScript',
            name: 'verifyUbuntu',
            precondition: { StringEquals: ['platformType', 'Linux'] },
            inputs: {
              timeoutSeconds: '3600',
              runCommand: [
                // aws:runShellScript runs /bin/sh (dash on Ubuntu): no pipefail here.
                'set -eu',
                ...writeScriptsBash('/opt/apt-verify'),
                "bash /opt/apt-verify/verify-apt.sh '{{ RepositoryUrl }}'",
              ],
            },
          },
        ],
      }
    );

    this.vpc = vpc;
    this.s3GatewayEndpoint = s3GatewayEndpoint;
    this.natInstance = natInstance;
    this.windowsLaunchTemplate = windowsLaunchTemplate;
    this.windowsInstance = windowsInstance;
    this.linuxInstance = linuxInstance;
    this.instanceRole = instanceRole;
    this.natRole = natRole;
    this.wslSetupDocument = wslSetupDocument;
    this.wslVerifyDocument = wslVerifyDocument;
    this.ubuntuVerifyDocument = ubuntuVerifyDocument;
  }
}
