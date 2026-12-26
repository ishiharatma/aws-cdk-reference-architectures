import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { AccessPointParams, FileSystemParams } from 'lib/types';

/** Props for {@link SharedFileSystemConstruct}. */
export interface SharedFileSystemConstructProps {
    readonly vpc: ec2.IVpc;
    /** Subnets for the mount targets (one per AZ) */
    readonly vpcSubnets: ec2.SubnetSelection;
    readonly fileSystemName: string;
    readonly fileSystem: FileSystemParams;
    readonly accessPoint: AccessPointParams;
}

const IA_POLICIES: Record<number, efs.LifecyclePolicy> = {
    1: efs.LifecyclePolicy.AFTER_1_DAY,
    7: efs.LifecyclePolicy.AFTER_7_DAYS,
    14: efs.LifecyclePolicy.AFTER_14_DAYS,
    30: efs.LifecyclePolicy.AFTER_30_DAYS,
    60: efs.LifecyclePolicy.AFTER_60_DAYS,
    90: efs.LifecyclePolicy.AFTER_90_DAYS,
    180: efs.LifecyclePolicy.AFTER_180_DAYS,
    270: efs.LifecyclePolicy.AFTER_270_DAYS,
    365: efs.LifecyclePolicy.AFTER_365_DAYS,
};

/**
 * Encrypted EFS file system with a TLS-only file system policy, a security group with no rules of its own
 * (consumers are allowed with `connections.allowDefaultPortFrom`), and one access point.
 */
export class SharedFileSystemConstruct extends Construct {
    /** The file system */
    public readonly fileSystem: efs.IFileSystem;
    /** The access point that consumers mount */
    public readonly accessPoint: efs.IAccessPoint;
    /** Security group of the mount targets */
    public readonly securityGroup: ec2.ISecurityGroup;

    /** Creates the file system, its policy and the access point. */
    constructor(scope: Construct, id: string, props: SharedFileSystemConstructProps) {
        super(scope, id);
        const fsp = props.fileSystem;
        const ap = props.accessPoint;

        const transitionToIa = IA_POLICIES[fsp.transitionToIaDays];
        if (!transitionToIa) {
            throw new Error(`transitionToIaDays must be one of ${Object.keys(IA_POLICIES).join(', ')}: ${fsp.transitionToIaDays}`);
        }
        if (!/^[0-7]{3,4}$/.test(ap.permissions)) {
            throw new Error(`accessPoint.permissions must be an octal mode such as 750: ${ap.permissions}`);
        }
        if (!ap.path.startsWith('/') || ap.path === '/') {
            throw new Error(`accessPoint.path must be a sub-directory such as /lambda: ${ap.path}`);
        }

        // No ingress rule here: each consumer opens TCP 2049 from its own security group only.
        // No egress either: mount targets only answer NFS requests.
        const securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
            vpc: props.vpc,
            description: `Mount targets of ${props.fileSystemName} (NFS 2049 from consumer security groups only)`,
            allowAllOutbound: false,
        });

        const fileSystem = new efs.FileSystem(this, 'FileSystem', {
            vpc: props.vpc,
            vpcSubnets: props.vpcSubnets,
            securityGroup,
            fileSystemName: props.fileSystemName,
            encrypted: true,
            performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
            throughputMode: fsp.throughputMode === 'elastic' ? efs.ThroughputMode.ELASTIC : efs.ThroughputMode.BURSTING,
            lifecyclePolicy: transitionToIa,
            outOfInfrequentAccessPolicy: fsp.transitionBackOnAccess ? efs.OutOfInfrequentAccessPolicy.AFTER_1_ACCESS : undefined,
            enableAutomaticBackups: fsp.enableAutomaticBackups,
            // With no file system policy, any client that reaches a mount target can mount with root access.
            // `allowAnonymousAccess: false` makes CDK add a statement that allows ClientWrite/ClientRootAccess only
            // through a mount target, without ClientMount, so a client must be allowed to mount by IAM.
            allowAnonymousAccess: false,
            removalPolicy: fsp.destroyOnRemoval ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
        });

        // Encryption in transit: reject every NFS connection that does not use TLS (mount option `tls`).
        // Lambda always mounts with TLS, so this only affects other clients.
        fileSystem.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'DenyUnencryptedTransport',
                effect: iam.Effect.DENY,
                principals: [new iam.AnyPrincipal()],
                actions: ['*'],
                conditions: { Bool: { 'aws:SecureTransport': 'false' } },
            }),
        );

        // The access point fixes the POSIX identity and the root directory, whatever the client's own user is.
        // EFS creates the directory on first use with the owner and permissions below.
        this.securityGroup = securityGroup;
        this.fileSystem = fileSystem;
        this.accessPoint = fileSystem.addAccessPoint('AccessPoint', {
            path: ap.path,
            posixUser: { uid: String(ap.uid), gid: String(ap.gid) },
            createAcl: { ownerUid: String(ap.uid), ownerGid: String(ap.gid), permissions: ap.permissions },
        });
    }
}
