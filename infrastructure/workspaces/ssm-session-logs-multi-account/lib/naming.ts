import { Environment } from '@common/parameters/environments';

/**
 * Name of the session log bucket. The StackSet in the management account and the bucket in the Log Archive
 * account are in different accounts, so both derive the name instead of passing a reference.
 */
export function sessionLogBucketName(project: string, environment: Environment, logArchiveAccountId: string): string {
  return `${project}-${environment}-ssm-session-logs-${logArchiveAccountId}`.toLowerCase();
}
