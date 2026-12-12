import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as schedulerTargets from 'aws-cdk-lib/aws-scheduler-targets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { AptMirrorParams } from 'lib/types';

/** Canonical's public SSM parameter for the latest Ubuntu 24.04 amd64 AMI (gp3). */
export const SYNC_AMI_PARAMETER =
  '/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id';

const SYNC_SCRIPT = path.join(__dirname, '../../src/ec2/apt-mirror-sync.sh');

/** Properties of {@link AptMirror}. */
export interface AptMirrorProps {
  readonly namePrefix: string;
  readonly params: AptMirrorParams;
  /**
   * IDs of the S3 gateway endpoints allowed to read the repository: the closed VPC's, plus the
   * verification VPC's when the verification stack is enabled.
   */
  readonly s3GatewayEndpointIds: string[];
  readonly removalPolicy: cdk.RemovalPolicy;
  readonly autoDeleteObjects: boolean;
}

/**
 * aptly filter: `Priority (required) | ... | git | curl`.
 * Exported for unit tests.
 */
export function buildAptlyFilter(params: Pick<AptMirrorParams, 'priorities' | 'packages'>): string {
  const terms = [
    ...params.priorities.map((priority) => `Priority (${priority})`),
    ...params.packages,
  ];
  if (terms.length === 0) {
    throw new Error('aptMirror: priorities and packages are both empty; nothing would be mirrored');
  }
  for (const term of params.packages) {
    // Debian package names: lowercase letters, digits, + - . (at least 2 chars)
    if (!/^[a-z0-9][a-z0-9+.-]+$/.test(term)) {
      throw new Error(`aptMirror: invalid package name "${term}"`);
    }
  }
  return terms.join(' | ');
}

/**
 * Filtered Ubuntu apt mirror published to S3 for a closed VPC.
 *
 * - **Repository bucket**: SSE-S3 (apt sends anonymous requests, which cannot use SSE-KMS).
 *   The bucket policy allows anonymous `GetObject` / `ListBucket` only through the closed VPC's
 *   S3 gateway endpoint. A policy with a fixed `aws:SourceVpce` condition is not "public" for
 *   Block Public Access, so all four BPA settings stay on. `ListBucket` turns missing keys into
 *   404 (which apt ignores for optional indexes) instead of 403.
 * - **Sync instance**: launched by EventBridge Scheduler (`ec2:RunInstances`) into a separate
 *   sync VPC with a public subnet and no inbound rules. It is never connected to the closed VPC.
 *   It shuts itself down when done (shutdown behavior: terminate), so nothing runs between syncs.
 * - **Signing key**: generated on the first run and kept in Secrets Manager.
 */
export class AptMirror extends Construct {
  public readonly bucket: s3.IBucket;
  public readonly logBucket: s3.IBucket;
  public readonly signingKey: secretsmanager.ISecret;
  public readonly syncVpc: ec2.IVpc;
  public readonly launchTemplate: ec2.ILaunchTemplate;
  public readonly role: iam.IRole;
  /** ID of the sync launch template. */
  public readonly launchTemplateId: string;
  /** Public subnet the sync instance is launched into. */
  public readonly syncSubnetId: string;
  /** `https://<bucket>.s3.<region>.amazonaws.com/<prefix>` */
  public readonly repositoryUrl: string;

  /**
   * Define the resources.
   *
   * @param scope - Parent construct
   * @param id - Construct ID
   * @param props - Construct properties
   */
  constructor(scope: Construct, id: string, props: AptMirrorProps) {
    super(scope, id);

    const { params } = props;
    const stack = cdk.Stack.of(this);
    const filter = buildAptlyFilter(params);
    if (params.architectures.length === 0 || params.components.length === 0) {
      throw new Error('aptMirror: architectures and components must not be empty');
    }

    // ------------------------------------------------------------------
    // S3: access logs + sync logs, and the repository
    // ------------------------------------------------------------------
    const logBucket = new s3.Bucket(this, 'LogBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: cdk.Duration.days(params.logRetentionDays) }],
      removalPolicy: props.removalPolicy,
      autoDeleteObjects: props.autoDeleteObjects,
    });

    const bucket = new s3.Bucket(this, 'RepositoryBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      serverAccessLogsBucket: logBucket,
      serverAccessLogsPrefix: 's3-access/',
      // Index files (dists/) are overwritten on every sync; keep the previous ones a week
      // for rollback.
      lifecycleRules: [{ noncurrentVersionExpiration: cdk.Duration.days(7) }],
      removalPolicy: props.removalPolicy,
      autoDeleteObjects: props.autoDeleteObjects,
    });
    if (props.s3GatewayEndpointIds.length === 0) {
      throw new Error('aptMirror: at least one S3 gateway endpoint must be allowed');
    }
    const endpointIds = props.s3GatewayEndpointIds;
    const fromClosedVpc = {
      StringEquals: { 'aws:SourceVpce': endpointIds.length === 1 ? endpointIds[0] : endpointIds },
    };
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AnonymousReadFromClosedVpcOnly',
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:GetObject'],
        resources: [bucket.arnForObjects('*')],
        conditions: fromClosedVpc,
      })
    );
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AnonymousListFromClosedVpcOnly',
        principals: [new iam.AnyPrincipal()],
        actions: ['s3:ListBucket'],
        resources: [bucket.bucketArn],
        conditions: fromClosedVpc,
      })
    );

    // ------------------------------------------------------------------
    // Signing key (placeholder until the first sync replaces it)
    // ------------------------------------------------------------------
    const signingKey = new secretsmanager.Secret(this, 'SigningKey', {
      description:
        'ASCII-armored GPG private key that signs the internal apt repository (created by the first sync)',
      removalPolicy: props.removalPolicy,
    });

    // ------------------------------------------------------------------
    // Sync VPC: one public subnet, no NAT, no inbound
    // ------------------------------------------------------------------
    const syncVpc = new ec2.Vpc(this, 'SyncVpc', {
      vpcName: `${props.namePrefix}-apt-sync-vpc`,
      ipAddresses: ec2.IpAddresses.cidr(params.syncVpcCidr),
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 28 }],
      restrictDefaultSecurityGroup: true,
    });
    const flowLogGroup = new logs.LogGroup(this, 'SyncVpcFlowLogGroup', {
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: props.removalPolicy,
    });
    new ec2.FlowLog(this, 'SyncVpcFlowLog', {
      resourceType: ec2.FlowLogResourceType.fromVpc(syncVpc),
      destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
      trafficType: ec2.FlowLogTrafficType.ALL,
    });
    const syncSubnet = syncVpc.publicSubnets[0];

    const securityGroup = new ec2.SecurityGroup(this, 'SyncSecurityGroup', {
      vpc: syncVpc,
      description: 'apt mirror sync instance: no inbound, HTTP/HTTPS outbound only',
      allowAllOutbound: false,
    });
    securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'Ubuntu archive (HTTP)');
    securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'AWS APIs, snap store');

    // ------------------------------------------------------------------
    // Sync instance role
    // ------------------------------------------------------------------
    const role = new iam.Role(this, 'SyncRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'apt mirror sync instance',
      managedPolicies: [
        // Session Manager for troubleshooting a running sync (public SSM endpoints).
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });
    bucket.grants.readWrite(role);
    logBucket.grants.put(role, 'sync-logs/*');
    signingKey.grantRead(role);
    signingKey.grantWrite(role);

    // ------------------------------------------------------------------
    // Launch template
    // ------------------------------------------------------------------
    const env: Record<string, string> = {
      REGION: stack.region,
      BUCKET: bucket.bucketName,
      PREFIX: params.prefix,
      LOG_BUCKET: logBucket.bucketName,
      SECRET_ID: signingKey.secretArn,
      RELEASE: params.release,
      ARCHITECTURES: params.architectures.join(','),
      COMPONENTS: params.components.join(','),
      UPSTREAM_URL: params.upstreamUrl,
      SECURITY_UPSTREAM_URL: params.securityUpstreamUrl,
      FILTER: filter,
      MAX_RUNTIME_MINUTES: String(params.maxRuntimeMinutes),
    };
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      ...Object.entries(env).map(
        ([key, value]) => `export ${key}='${value.replace(/'/g, `'\\''`)}'`
      ),
      fs.readFileSync(SYNC_SCRIPT, 'utf8')
    );

    const launchTemplate = new ec2.LaunchTemplate(this, 'SyncLaunchTemplate', {
      launchTemplateName: `${props.namePrefix}-apt-mirror-sync`,
      // Resolved by EC2 at every launch: each sync starts from the latest Ubuntu AMI.
      machineImage: ec2.MachineImage.resolveSsmParameterAtLaunch(SYNC_AMI_PARAMETER, {
        os: ec2.OperatingSystemType.LINUX,
        userData,
      }),
      userData,
      instanceType: new ec2.InstanceType(params.instanceType),
      role,
      securityGroup,
      requireImdsv2: true,
      instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
      spotOptions: params.useSpot
        ? {
            requestType: ec2.SpotRequestType.ONE_TIME,
            interruptionBehavior: ec2.SpotInstanceInterruption.TERMINATE,
          }
        : undefined,
      blockDevices: [
        {
          deviceName: '/dev/sda1',
          volume: ec2.BlockDeviceVolume.ebs(params.volumeSizeGiB, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            deleteOnTermination: true,
          }),
        },
      ],
    });
    cdk.Tags.of(launchTemplate).add('Name', `${props.namePrefix}-apt-mirror-sync`);
    // Always defined for a launch template created in this stack.
    const launchTemplateId = launchTemplate.launchTemplateId as string;

    // ------------------------------------------------------------------
    // EventBridge Scheduler -> ec2:RunInstances
    // ------------------------------------------------------------------
    const arn = (resource: string, account = stack.account): string =>
      `arn:${stack.partition}:ec2:${stack.region}:${account}:${resource}`;
    new scheduler.Schedule(this, 'Schedule', {
      scheduleName: `${props.namePrefix}-apt-mirror-sync`,
      description: 'Launch the apt mirror sync instance',
      schedule: scheduler.ScheduleExpression.expression(params.scheduleExpression, params.timeZone),
      target: new schedulerTargets.Universal({
        service: 'ec2',
        action: 'runInstances',
        input: scheduler.ScheduleTargetInput.fromObject({
          LaunchTemplate: {
            LaunchTemplateId: launchTemplateId,
            Version: '$Latest',
          },
          MinCount: 1,
          MaxCount: 1,
          SubnetId: syncSubnet.subnetId,
        }),
        retryAttempts: 2,
        policyStatements: [
          new iam.PolicyStatement({
            actions: ['ec2:RunInstances'],
            resources: [
              arn(`launch-template/${launchTemplateId}`),
              arn(`subnet/${syncSubnet.subnetId}`),
              arn(`security-group/${securityGroup.securityGroupId}`),
              arn('instance/*'),
              arn('volume/*'),
              arn('network-interface/*'),
              arn('spot-instances-request/*'),
              arn('image/*', ''),
            ],
          }),
          new iam.PolicyStatement({
            actions: ['ec2:CreateTags'],
            resources: [
              arn('instance/*'),
              arn('volume/*'),
              arn('network-interface/*'),
              arn('spot-instances-request/*'),
            ],
            conditions: { StringEquals: { 'ec2:CreateAction': 'RunInstances' } },
          }),
          new iam.PolicyStatement({
            // The launch template resolves the AMI ID from this public parameter at launch.
            actions: ['ssm:GetParameters'],
            resources: [
              `arn:${stack.partition}:ssm:${stack.region}::parameter${SYNC_AMI_PARAMETER}`,
            ],
          }),
          new iam.PolicyStatement({
            actions: ['iam:PassRole'],
            resources: [role.roleArn],
            conditions: { StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' } },
          }),
          new iam.PolicyStatement({
            // First Spot request in an account creates AWSServiceRoleForEC2Spot.
            actions: ['iam:CreateServiceLinkedRole'],
            resources: [
              `arn:${stack.partition}:iam::${stack.account}:role/aws-service-role/spot.amazonaws.com/AWSServiceRoleForEC2Spot`,
            ],
            conditions: { StringEquals: { 'iam:AWSServiceName': 'spot.amazonaws.com' } },
          }),
        ],
      }),
    });

    this.bucket = bucket;
    this.logBucket = logBucket;
    this.signingKey = signingKey;
    this.syncVpc = syncVpc;
    this.launchTemplate = launchTemplate;
    this.role = role;
    this.launchTemplateId = launchTemplateId;
    this.syncSubnetId = syncSubnet.subnetId;
    this.repositoryUrl = `https://${bucket.bucketRegionalDomainName}/${params.prefix}`;
  }
}
