/** Everything this pattern needs to know about the organization and the two delivery methods. */
export interface SessionLogsParams {
  /** Organization ID (`o-...`). Limits the bucket policy and the centralization rule to the organization. */
  readonly organizationId: string;
  /** Management account. The StackSet is created here. */
  readonly managementAccountId: string;
  /** Log Archive account. Owns the bucket and the central log group. */
  readonly logArchiveAccountId: string;
  /** Where the Session Manager preferences are distributed. */
  readonly targets: TargetParams;
  /** Session settings written to the preferences document of every target account and Region. */
  readonly session: SessionParams;
  /** S3 delivery. Leave it out to disable. At least one of `s3` and `cloudWatchLogs` is required. */
  readonly s3?: S3DeliveryParams;
  /** CloudWatch Logs delivery with cross-account centralization. Leave it out to disable. */
  readonly cloudWatchLogs?: CloudWatchLogsDeliveryParams;
}

/** StackSet deployment targets. */
export interface TargetParams {
  /** OU IDs (`ou-...`) or the root ID (`r-...`). Child OUs are included. */
  readonly organizationalUnitIds: string[];
  /** Limits the deployment to these accounts inside the OUs. Leave it out for all accounts. */
  readonly accountIds?: string[];
  /** Regions that get the preferences document. Session Manager reads one document per Region. */
  readonly regions: string[];
  /**
   * Deploy to accounts that join the OUs later. StackSets ignores the account filter for automatic
   * deployments, so this cannot be combined with `accountIds`.
   */
  readonly autoDeployment: boolean;
}

/** Session Manager preferences that do not depend on the delivery method. */
export interface SessionParams {
  /** Minutes of inactivity before a session ends (1-60). */
  readonly idleSessionTimeoutMinutes: number;
  /** Maximum session duration in minutes (1-1440). */
  readonly maxSessionDurationMinutes: number;
  /** Commands run at the start of each Linux session. */
  readonly linuxShellProfile?: string;
}

/** SSM Agent uploads each session log straight to a bucket in the Log Archive account. */
export interface S3DeliveryParams {
  /** Days to keep the logs. Also applied to noncurrent versions. */
  readonly expirationDays: number;
  /**
   * Organization paths (`o-.../r-.../ou-.../*`) that may write. Leave it out to allow the whole organization.
   */
  readonly principalOrgPaths?: string[];
}

/** SSM Agent writes to a local log group, and a centralization rule copies it to the Log Archive account. */
export interface CloudWatchLogsDeliveryParams {
  /** Log group name, the same in the source accounts and in the Log Archive account. */
  readonly logGroupName: string;
  /** Retention in the source accounts. Must be a value that CloudWatch Logs accepts. */
  readonly sourceRetentionDays: number;
  /** Retention in the Log Archive account. Must be a value that CloudWatch Logs accepts. */
  readonly centralRetentionDays: number;
  /**
   * Create `AWSServiceRoleForObservabilityAdmin` in the management account.
   * Set to `false` when it exists, for example after trusted access was enabled in the CloudWatch console.
   */
  readonly createManagementServiceLinkedRole: boolean;
  /** Create `AWSServiceRoleForObservabilityAdmin_LogsCentralization` in the Log Archive account. */
  readonly createCentralizationServiceLinkedRole: boolean;
}
