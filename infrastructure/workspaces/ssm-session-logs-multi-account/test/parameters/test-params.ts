import { CloudWatchLogsDeliveryParams, SessionLogsParams } from 'lib/types';

/** CloudWatch Logs settings of {@link testParams}. */
export const testCloudWatchLogs: CloudWatchLogsDeliveryParams = {
  logGroupName: '/ssm/session-logs',
  sourceRetentionDays: 90,
  centralRetentionDays: 1096,
  createManagementServiceLinkedRole: true,
  createCentralizationServiceLinkedRole: true,
};

/** Both delivery methods, whole organization. */
export const testParams: SessionLogsParams = {
  organizationId: 'o-exampleorg1',
  managementAccountId: '111111111111',
  logArchiveAccountId: '222222222222',
  targets: { organizationalUnitIds: ['r-abcd'], regions: ['ap-northeast-1'], autoDeployment: true },
  session: { idleSessionTimeoutMinutes: 20, maxSessionDurationMinutes: 60 },
  s3: { expirationDays: 1095 },
  cloudWatchLogs: testCloudWatchLogs,
};

/** S3 delivery only. */
export const s3OnlyParams: SessionLogsParams = { ...testParams, cloudWatchLogs: undefined };

/** CloudWatch Logs delivery only. */
export const cloudWatchLogsOnlyParams: SessionLogsParams = { ...testParams, s3: undefined };
