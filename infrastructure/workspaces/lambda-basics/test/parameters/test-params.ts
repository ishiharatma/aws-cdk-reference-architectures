import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    lambdaBasics: {
        memorySize: 256,
        timeoutSeconds: 10,
        reservedConcurrentExecutions: 5,
        logRetentionDays: 14,
        applicationLogLevel: 'INFO',
        greeting: 'Hello from test',
        asyncInvoke: {
            maxEventAgeSeconds: 3600,
            retryAttempts: 2,
        },
        alarms: {
            errorsThreshold: 1,
            throttlesThreshold: 1,
            periodMinutes: 5,
            notificationEmail: 'ops@example.com',
        },
    },
};

params[Environment.TEST] = testParams;
