import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import { AptMirrorParams, AptVerificationParams, DirectoryParams, NetworkParams } from 'lib/types';

/**
 * Network layout shared by every environment of this reference.
 *
 * 10.1.0.0/23 is split so that WorkSpaces get the largest blocks (/25 each) and the
 * remaining /24 holds AD, endpoints, management and the Transit Gateway attachment.
 * WorkSpaces Personal in Tokyo supports only apne1-az1 and apne1-az4, so every tier uses
 * those two AZ IDs. 10.1.1.128/26 and 10.1.1.192/27 are left unallocated as spare.
 */
export const referenceNetwork: NetworkParams = {
  vpcCidr: '10.1.0.0/23',
  workspacesSubnets: [
    { name: 'ws-az1', availabilityZoneId: 'apne1-az1', cidr: '10.1.0.0/25' },
    { name: 'ws-az4', availabilityZoneId: 'apne1-az4', cidr: '10.1.0.128/25' },
  ],
  directorySubnets: [
    { name: 'ad-az1', availabilityZoneId: 'apne1-az1', cidr: '10.1.1.0/28' },
    { name: 'ad-az4', availabilityZoneId: 'apne1-az4', cidr: '10.1.1.16/28' },
  ],
  endpointSubnets: [
    { name: 'vpce-az1', availabilityZoneId: 'apne1-az1', cidr: '10.1.1.32/27' },
    { name: 'vpce-az4', availabilityZoneId: 'apne1-az4', cidr: '10.1.1.64/27' },
  ],
  managementSubnets: [
    { name: 'manage-az1', availabilityZoneId: 'apne1-az1', cidr: '10.1.1.96/28' },
    { name: 'manage-az4', availabilityZoneId: 'apne1-az4', cidr: '10.1.1.112/28' },
  ],
  transitGatewaySubnets: [
    { name: 'tgw-az1', availabilityZoneId: 'apne1-az1', cidr: '10.1.1.224/28' },
    { name: 'tgw-az4', availabilityZoneId: 'apne1-az4', cidr: '10.1.1.240/28' },
  ],
  // Endpoints the management instance needs to be operated by SSM without internet access
  // (Run Command / Session Manager / Fleet Manager RDP), to read the AD admin secret and to
  // ship logs. WorkSpaces streaming and Managed AD need no endpoint: both are reached through
  // AWS-managed network interfaces. Add development endpoints (e.g. `codecommit`,
  // `codeartifact.api`, `codeartifact.repositories`, `ecr.api`, `ecr.dkr`, `sts`) here when
  // developers need them from WorkSpaces.
  interfaceEndpoints: ['ssm', 'ssmmessages', 'ec2messages', 'secretsmanager', 'logs'],
  flowLogRetention: logs.RetentionDays.THREE_MONTHS,
};

/**
 * AD design shared by every environment: OU tree, security groups, PSO and GPO values.
 *
 * `OU=WSDEV`, `OU=Computers,OU=WSDEV` and `OU=Users,OU=WSDEV` are created by Managed AD
 * itself; everything below is created by the bootstrap script on the management instance.
 */
export const referenceDirectory: DirectoryParams = {
  domainName: 'wsdev.example.co.jp',
  netBiosName: 'WSDEV',
  edition: 'Standard',
  organizationalUnits: [
    { name: 'WorkSpaces', parent: 'OU=Computers', description: 'Computer accounts of WorkSpaces' },
    {
      name: 'ImageBuild',
      parent: 'OU=Computers',
      description: 'WorkSpaces used to build custom images',
    },
    {
      name: 'Admin',
      parent: 'OU=Computers',
      description: 'Management instances (GPO editing, log collection)',
    },
    { name: 'Employees', parent: 'OU=Users', description: 'In-house developers' },
    { name: 'Vendors', parent: 'OU=Users', description: 'Vendor staff' },
    { name: 'Admins', parent: 'OU=Users', description: 'Team administrator accounts (adm-<name>)' },
    { name: 'Disabled', parent: 'OU=Users', description: 'Accounts disabled for inactivity' },
    { name: 'Groups', parent: '', description: 'Security groups of the WorkSpaces environment' },
  ],
  groups: [
    { name: 'WS-Users', parent: 'OU=Groups', description: 'All WorkSpaces users' },
    {
      name: 'WS-LocalAdmins',
      parent: 'OU=Groups',
      description: 'Users temporarily granted local administrator',
    },
    { name: 'WS-Admins', parent: 'OU=Groups', description: 'Team administrator accounts' },
    {
      name: 'Vendor-UserManagers',
      parent: 'OU=Groups',
      description: 'Vendor staff who manage users',
    },
  ],
  // Placeholder values: align with the security department's standard before production.
  passwordPolicy: {
    psoName: 'CustomerPSO-01',
    appliesToGroup: 'WS-Users',
    minPasswordLength: 14,
    passwordHistoryCount: 24,
    maxPasswordAgeDays: 90,
    lockoutThreshold: 5,
    lockoutDurationMinutes: 30,
    lockoutObservationWindowMinutes: 30,
  },
  groupPolicy: {
    inactivityTimeoutSeconds: 900,
    // Event 4688 for every process fills the default 20 MB log in days; 1 GB is the starting
    // point for keeping the ~2-week PoC period. Adjust after observing the real volume.
    securityLogMaxSizeKb: 1048576,
  },
};

/**
 * apt mirror for Ubuntu 24.04 on WSL. Disabled by default: set `enabled: true` in the
 * environment's parameter file to create the stack.
 *
 * Only packages matching `priorities` / `packages` (and their dependencies) are mirrored, so the
 * pool stays small enough to be rebuilt from scratch on every run.
 */
export const referenceAptMirror: AptMirrorParams = {
  enabled: false,
  release: 'noble',
  architectures: ['amd64'],
  components: ['main', 'universe'],
  // Regional EC2 mirror of archive.ubuntu.com: fast and free of internet egress charges.
  upstreamUrl: 'http://ap-northeast-1.ec2.archive.ubuntu.com/ubuntu',
  // Security updates reach security.ubuntu.com first.
  securityUpstreamUrl: 'http://security.ubuntu.com/ubuntu',
  priorities: ['required', 'important', 'standard'],
  packages: [
    'ubuntu-wsl',
    'build-essential',
    'git',
    'curl',
    'unzip',
    'jq',
    'python3-pip',
    'python3-venv',
  ],
  prefix: 'ubuntu',
  // Every Monday 03:00 JST.
  scheduleExpression: 'cron(0 3 ? * MON *)',
  timeZone: cdk.TimeZone.ASIA_TOKYO,
  instanceType: 't3.medium',
  useSpot: true,
  volumeSizeGiB: 50,
  maxRuntimeMinutes: 180,
  syncVpcCidr: '10.255.255.0/27',
  logRetentionDays: 90,
};

/**
 * EC2 verification environment for the apt mirror: Windows Server + WSL2 and Ubuntu in a
 * private subnet whose only way out is an optional NAT instance route.
 */
export const referenceAptVerification: AptVerificationParams = {
  enabled: false,
  vpcCidr: '10.255.254.0/24',
  egressEnabled: true,
  // Not t4g.nano: on Amazon Linux 2023 its 0.5 GiB is not enough for the boot-time
  // `dnf install iptables-services` (OOM-killed), and the instance then forwards nothing.
  natInstanceType: 't4g.micro',
  // Smallest 8th-generation Intel size with nested virtualization (2 vCPU / 8 GiB).
  windowsInstanceType: 'm8i.large',
  linuxInstanceType: 't3.micro',
  windowsVolumeSizeGiB: 60,
};
