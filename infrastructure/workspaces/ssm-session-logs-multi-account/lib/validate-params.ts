import * as logs from 'aws-cdk-lib/aws-logs';
import { SessionLogsParams } from 'lib/types';

const ACCOUNT_ID = /^\d{12}$/;
const RETENTION_DAYS = Object.values(logs.RetentionDays).filter((v): v is number => typeof v === 'number' && v !== logs.RetentionDays.INFINITE);

/**
 * Checks the parameters at synth time. Most of these mistakes deploy without an error and then lose logs.
 *
 * @param p - parameters to check
 * @throws Error that lists every problem
 */
export function validateSessionLogsParams(p: SessionLogsParams): void {
  const errors: string[] = [];
  const check = (ok: boolean, message: string): void => {
    if (!ok) errors.push(message);
  };
  const checkRange = (name: string, value: number, min: number, max: number): void =>
    check(Number.isInteger(value) && value >= min && value <= max, `${name} must be an integer from ${min} to ${max}, got ${value}`);

  check(/^o-[a-z0-9]{10,32}$/.test(p.organizationId), `organizationId must look like o-xxxxxxxxxx, got "${p.organizationId}"`);
  check(ACCOUNT_ID.test(p.managementAccountId), `managementAccountId must be 12 digits, got "${p.managementAccountId}"`);
  check(ACCOUNT_ID.test(p.logArchiveAccountId), `logArchiveAccountId must be 12 digits, got "${p.logArchiveAccountId}"`);
  check(p.managementAccountId !== p.logArchiveAccountId, 'logArchiveAccountId must differ from managementAccountId');

  const { organizationalUnitIds, accountIds, regions, autoDeployment } = p.targets;
  check(organizationalUnitIds.length > 0, 'targets.organizationalUnitIds must not be empty');
  for (const id of organizationalUnitIds) {
    check(/^(ou-[a-z0-9]{4,32}-[a-z0-9]{8,32}|r-[a-z0-9]{4,32})$/.test(id), `targets.organizationalUnitIds: "${id}" is neither an OU ID nor a root ID`);
  }
  check(regions.length > 0, 'targets.regions must not be empty');
  if (accountIds) {
    check(accountIds.length > 0, 'targets.accountIds must not be empty; leave it out to target all accounts');
    for (const id of accountIds) {
      check(ACCOUNT_ID.test(id), `targets.accountIds: "${id}" must be 12 digits`);
    }
    check(!accountIds.includes(p.managementAccountId), 'targets.accountIds: StackSets does not deploy to the management account');
    check(!autoDeployment, 'targets.autoDeployment ignores targets.accountIds: turn one of them off');
    check(
      !(p.cloudWatchLogs && accountIds.includes(p.logArchiveAccountId)),
      'targets.accountIds: the Log Archive account already owns a log group with the same name when cloudWatchLogs is enabled',
    );
  }

  checkRange('session.idleSessionTimeoutMinutes', p.session.idleSessionTimeoutMinutes, 1, 60);
  checkRange('session.maxSessionDurationMinutes', p.session.maxSessionDurationMinutes, 1, 1440);

  check(!!p.s3 || !!p.cloudWatchLogs, 'enable at least one of s3 and cloudWatchLogs');
  if (p.s3) {
    checkRange('s3.expirationDays', p.s3.expirationDays, 1, 36500);
    check(p.s3.principalOrgPaths?.length !== 0, 's3.principalOrgPaths must not be empty; leave it out to allow the organization');
    for (const path of p.s3.principalOrgPaths ?? []) {
      check(path.startsWith(`${p.organizationId}/`), `s3.principalOrgPaths: "${path}" must start with "${p.organizationId}/"`);
    }
  }
  if (p.cloudWatchLogs) {
    const { logGroupName, sourceRetentionDays, centralRetentionDays } = p.cloudWatchLogs;
    check(/^[\w./#-]{1,512}$/.test(logGroupName), `cloudWatchLogs.logGroupName is not a valid log group name: "${logGroupName}"`);
    check(RETENTION_DAYS.includes(sourceRetentionDays), `cloudWatchLogs.sourceRetentionDays: ${sourceRetentionDays} is not supported by CloudWatch Logs`);
    check(RETENTION_DAYS.includes(centralRetentionDays), `cloudWatchLogs.centralRetentionDays: ${centralRetentionDays} is not supported by CloudWatch Logs`);
  }

  if (errors.length > 0) {
    throw new Error(`Invalid session log parameters:\n- ${errors.join('\n- ')}`);
  }
}
