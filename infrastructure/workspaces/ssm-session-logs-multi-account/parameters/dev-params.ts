import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/** Splits a comma-separated environment variable. Returns `undefined` when it is unset or empty. */
const list = (value: string | undefined): string[] | undefined => {
  const items = value?.split(',').map((v) => v.trim()).filter(Boolean);
  return items?.length ? items : undefined;
};

const region = process.env.CDK_DEFAULT_REGION || 'ap-northeast-1';
const targetAccountIds = list(process.env.TARGET_ACCOUNT_IDS);

/**
 * Development environment parameters.
 *
 * This is a public repository, so the organization and account IDs come from environment variables.
 * In a private repository, write them here.
 */
const devParams: EnvParams = {
  // Fails the deployment when the profile does not belong to the management account
  accountId: process.env.MANAGEMENT_ACCOUNT_ID,
  region,
  tags: {},

  sessionLogs: {
    organizationId: process.env.ORGANIZATION_ID ?? '',
    managementAccountId: process.env.MANAGEMENT_ACCOUNT_ID ?? '',
    logArchiveAccountId: process.env.LOG_ARCHIVE_ACCOUNT_ID ?? '',
    targets: {
      organizationalUnitIds: list(process.env.TARGET_OU_IDS) ?? [],
      accountIds: targetAccountIds,
      regions: [region],
      autoDeployment: !targetAccountIds,
    },
    session: {
      idleSessionTimeoutMinutes: 20,
      maxSessionDurationMinutes: 60,
    },
    // Remove one of the two blocks to use only the other delivery method
    s3: {
      expirationDays: 1095,
    },
    cloudWatchLogs: {
      logGroupName: '/ssm/session-logs',
      sourceRetentionDays: 90,
      centralRetentionDays: 1096,
      createManagementServiceLinkedRole: true,
      createCentralizationServiceLinkedRole: true,
    },
  },
};

params[Environment.DEVELOPMENT] = devParams;
