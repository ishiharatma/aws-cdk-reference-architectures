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
  microvm: {
    baseImageArn: 'arn:aws:lambda:ap-northeast-1:aws:microvm-image:al2023-1',
    baseImageVersion: '1',
    memoryMiB: 4096,
  },
  session: { maxIdleMinutes: 10, suspendedHours: 7, maxDurationHours: 8 },
};

// Register in the params object
params[Environment.TEST] = testParams;
