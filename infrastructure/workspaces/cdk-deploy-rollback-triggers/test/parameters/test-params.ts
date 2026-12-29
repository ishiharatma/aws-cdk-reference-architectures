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
  alarms: {
    errorEvaluationPeriods: 1,
    heartbeatEvaluationPeriods: 3,
  },
  logRetentionDays: 7,
};

// Register in the params object
params[Environment.TEST] = testParams;
