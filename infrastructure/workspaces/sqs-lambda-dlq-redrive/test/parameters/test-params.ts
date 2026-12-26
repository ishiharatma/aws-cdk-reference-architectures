import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    dlqRedrive: {
        queue: {
            encryption: 'SQS_MANAGED',
            retentionDays: 4,
            dlqRetentionDays: 14,
            maxReceiveCount: 3,
        },
        consumer: {
            timeoutSeconds: 30,
            memorySize: 256,
            batchSize: 10,
            maxBatchingWindowSeconds: 5,
            maxConcurrency: 5,
            logRetentionDays: 14,
        },
        alarms: {
            oldestMessageAgeSeconds: 300,
            oldestMessageAgeEvaluationPeriods: 3,
            notificationEmail: 'ops@example.com',
        },
    },
};

params[Environment.TEST] = testParams;
