import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    orderFlow: {
        logging: { level: 'ALL', includeExecutionData: true, retentionDays: 14 },
        tracingEnabled: true,
        executionTimeoutMinutes: 5,
        confirmationWaitSeconds: 10,
        mapMaxConcurrency: 5,
        lambdaRetry: { maxAttempts: 3, intervalSeconds: 2, backoffRate: 2, maxDelaySeconds: 10 },
        dynamoRetry: { maxAttempts: 5, intervalSeconds: 1, backoffRate: 2, maxDelaySeconds: 8 },
        notificationEmail: 'ops@example.com',
    },
};

params[Environment.TEST] = testParams;
