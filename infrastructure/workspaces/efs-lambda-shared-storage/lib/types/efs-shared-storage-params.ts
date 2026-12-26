/**
 * Network parameters. The VPC has isolated subnets only: no NAT gateway and no internet gateway.
 */
export interface NetworkParams {
    /** CIDR of the VPC */
    readonly vpcCidr: string;
    /** Number of AZs. EFS creates one mount target per AZ. */
    readonly maxAzs: number;
}

/**
 * Parameters of the EFS file system.
 */
export interface FileSystemParams {
    /** Days without access before a file moves to Infrequent Access (1, 7, 14, 30, 60, 90, 180, 270 or 365) */
    readonly transitionToIaDays: number;
    /** Move a file back to Standard on its first access after the transition */
    readonly transitionBackOnAccess: boolean;
    /** Enable the EFS automatic backups (AWS Backup default plan, daily, 35-day retention) */
    readonly enableAutomaticBackups: boolean;
    /** `elastic` (pay per GiB transferred) or `bursting` (throughput grows with stored size) */
    readonly throughputMode: 'elastic' | 'bursting';
    /** Delete the file system with the stack. Keep `false` for real data. */
    readonly destroyOnRemoval: boolean;
}

/**
 * Parameters of the EFS access point used by the Lambda function.
 */
export interface AccessPointParams {
    /** Root directory of the access point, created on first use with `ownerUid`/`ownerGid`/`permissions` */
    readonly path: string;
    /** POSIX user ID that every request through the access point runs as */
    readonly uid: number;
    /** POSIX group ID that every request through the access point runs as */
    readonly gid: number;
    /** Octal permissions of the root directory when EFS creates it (e.g. `750`) */
    readonly permissions: string;
}

/**
 * Parameters of the sample Lambda function that mounts the file system.
 */
export interface FunctionParams {
    /** Local mount path. Lambda requires it to start with `/mnt/`. */
    readonly mountPath: string;
    /** Memory size (MB) */
    readonly memorySize: number;
    /** Timeout (seconds) */
    readonly timeoutSeconds: number;
}

/**
 * Parameters for the EFS shared storage pattern.
 */
export interface EfsSharedStorageParams {
    readonly network: NetworkParams;
    readonly fileSystem: FileSystemParams;
    readonly accessPoint: AccessPointParams;
    readonly function: FunctionParams;
}
