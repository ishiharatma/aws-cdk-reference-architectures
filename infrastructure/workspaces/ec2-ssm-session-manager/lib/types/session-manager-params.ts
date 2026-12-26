/**
 * Parameters for the EC2 + Systems Manager Session Manager pattern.
 */
export interface Ec2SsmSessionManagerParams {
    /** CIDR of the VPC. The VPC has only private isolated subnets (no IGW, no NAT). */
    readonly vpcCidr: string;
    /**
     * Number of AZs for the isolated subnets and the interface endpoints. Each interface endpoint is billed
     * per AZ, so 1 keeps the sample cheap; use 2 or more when the instances run in several AZs.
     */
    readonly maxAzs: number;
    /** Instance type. Must be an AWS Graviton (arm64) type, e.g. `t4g.nano`, because the AMI is arm64. */
    readonly instanceType: string;
    /** Size of the encrypted gp3 root volume (GiB). Amazon Linux 2023 needs at least 2 GiB; 8 is the usual default. */
    readonly rootVolumeSizeGiB: number;
    /** CloudWatch detailed (1-minute) monitoring. Costs extra per metric. */
    readonly detailedMonitoring: boolean;
    /** EC2 termination protection (`DisableApiTermination`). Recommended for production. */
    readonly disableApiTermination: boolean;
    /** Session Manager preferences. */
    readonly session: SessionPreferencesParams;
}

/**
 * Account/Region-wide Session Manager preferences (`SSM-SessionManagerRunShell`).
 */
export interface SessionPreferencesParams {
    /**
     * Create the `SSM-SessionManagerRunShell` document. There is only one per account and Region: set this to
     * `false` when it already exists (for example after the preferences were saved once in the console),
     * otherwise the stack fails to create it.
     */
    readonly createPreferencesDocument: boolean;
    /** Minutes of inactivity before a session is ended (1-60). */
    readonly idleSessionTimeoutMinutes: number;
    /** Maximum session duration in minutes (1-1440). */
    readonly maxSessionDurationMinutes: number;
    /** Days to keep the session logs in CloudWatch Logs. */
    readonly logRetentionDays: number;
    /**
     * Encrypt the session data stream with the customer managed key (in addition to TLS). Adds a KMS
     * interface endpoint, and the operator needs `kms:GenerateDataKey` on the key.
     */
    readonly encryptSessionData: boolean;
    /** Shell profile run at the start of every Linux session (e.g. `cd ~ && bash`). */
    readonly linuxShellProfile?: string;
}
