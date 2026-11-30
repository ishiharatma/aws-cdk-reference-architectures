import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 *
 * Static values only (no env-var / network lookups) so snapshots stay deterministic.
 */
const testParams: EnvParams = {
  region: 'ap-northeast-1',
  tags: {},
  workflow: {
    executionTimeoutDays: 1,
    retentionDays: 7,
    invocationTimeoutSeconds: 300,
  },
  job: {
    planTimeoutMinutes: 10,
    approvalTimeoutMinutes: 60,
    applyTimeoutMinutes: 10,
    heartbeatIntervalSeconds: 30,
  },
  microvm: {
    baseImageArn: 'arn:aws:lambda:ap-northeast-1:aws:microvm-image:al2023-1',
    baseImageVersion: '1',
  },
  apiThrottle: { rateLimit: 5, burstLimit: 10 },
  alertEmails: ['ops@example.com'],
};

// Register in the params object
params[Environment.TEST] = testParams;
