import { SessionLogsParams } from 'lib/types';
import { validateSessionLogsParams } from 'lib/validate-params';
import { cloudWatchLogsOnlyParams, s3OnlyParams, testCloudWatchLogs, testParams } from 'test/parameters';

const targets = testParams.targets;
const cloudWatchLogs = testCloudWatchLogs;

describe('validateSessionLogsParams', () => {
  test.each<[string, SessionLogsParams]>([
    ['both methods', testParams],
    ['S3 only', s3OnlyParams],
    ['CloudWatch Logs only', cloudWatchLogsOnlyParams],
    ['selected accounts', { ...testParams, targets: { ...targets, accountIds: ['333333333333'], autoDeployment: false } }],
    ['Log Archive account as an S3-only target', { ...s3OnlyParams, targets: { ...targets, accountIds: ['222222222222'], autoDeployment: false } }],
    ['an OU ID', { ...testParams, targets: { ...targets, organizationalUnitIds: ['ou-abcd-12345678'] } }],
    ['idle timeout lower bound', { ...testParams, session: { idleSessionTimeoutMinutes: 1, maxSessionDurationMinutes: 1 } }],
    ['idle timeout upper bound', { ...testParams, session: { idleSessionTimeoutMinutes: 60, maxSessionDurationMinutes: 1440 } }],
  ])('accepts %s', (_name, params) => {
    expect(() => validateSessionLogsParams(params)).not.toThrow();
  });

  test.each<[string, Partial<SessionLogsParams>, string]>([
    ['missing organization ID', { organizationId: '' }, 'organizationId must look like'],
    ['bad management account', { managementAccountId: '123' }, 'managementAccountId must be 12 digits'],
    ['bad Log Archive account', { logArchiveAccountId: '' }, 'logArchiveAccountId must be 12 digits'],
    ['same account twice', { logArchiveAccountId: '111111111111' }, 'must differ from managementAccountId'],
    ['no OU', { targets: { ...targets, organizationalUnitIds: [] } }, 'organizationalUnitIds must not be empty'],
    ['bad OU ID', { targets: { ...targets, organizationalUnitIds: ['o-exampleorg1'] } }, 'neither an OU ID nor a root ID'],
    ['no Region', { targets: { ...targets, regions: [] } }, 'regions must not be empty'],
    ['empty account list', { targets: { ...targets, accountIds: [], autoDeployment: false } }, 'accountIds must not be empty'],
    ['management account as a target', { targets: { ...targets, accountIds: ['111111111111'], autoDeployment: false } }, 'does not deploy to the management account'],
    ['account filter with automatic deployment', { targets: { ...targets, accountIds: ['333333333333'] } }, 'autoDeployment ignores'],
    ['Log Archive account as a target', { targets: { ...targets, accountIds: ['222222222222'], autoDeployment: false } }, 'already owns a log group'],
    ['idle timeout 0', { session: { idleSessionTimeoutMinutes: 0, maxSessionDurationMinutes: 60 } }, 'idleSessionTimeoutMinutes'],
    ['idle timeout 61', { session: { idleSessionTimeoutMinutes: 61, maxSessionDurationMinutes: 60 } }, 'idleSessionTimeoutMinutes'],
    ['duration 1441', { session: { idleSessionTimeoutMinutes: 20, maxSessionDurationMinutes: 1441 } }, 'maxSessionDurationMinutes'],
    ['no delivery method', { s3: undefined, cloudWatchLogs: undefined }, 'at least one of s3 and cloudWatchLogs'],
    ['expiration 0', { s3: { expirationDays: 0 } }, 's3.expirationDays'],
    ['organization path of another organization', { s3: { expirationDays: 1, principalOrgPaths: ['o-other/*'] } }, 'must start with "o-exampleorg1/"'],
    ['empty organization paths', { s3: { expirationDays: 1, principalOrgPaths: [] } }, 'principalOrgPaths must not be empty'],
    ['log group name with a quote', { cloudWatchLogs: { ...cloudWatchLogs, logGroupName: "/ssm' OR 'x" } }, 'not a valid log group name'],
    ['source retention', { cloudWatchLogs: { ...cloudWatchLogs, sourceRetentionDays: 91 } }, 'sourceRetentionDays: 91'],
    ['central retention', { cloudWatchLogs: { ...cloudWatchLogs, centralRetentionDays: 1095 } }, 'centralRetentionDays: 1095'],
  ])('rejects %s', (_name, overrides, message) => {
    expect(() => validateSessionLogsParams({ ...testParams, ...overrides })).toThrow(message);
  });

  test('reports every problem at once', () => {
    expect(() => validateSessionLogsParams({ ...testParams, organizationId: '', managementAccountId: '' })).toThrow(/organizationId[\s\S]*managementAccountId/);
  });
});
