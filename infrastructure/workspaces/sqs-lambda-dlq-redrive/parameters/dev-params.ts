import { params, EnvParams } from 'parameters/environments';
import { Environment } from "@common/parameters/environments";

/**
 * Development Environment Parameters
 */
const devParams: EnvParams = {
    // Account ID
    //accountId: process.env.CDK_DEFAULT_ACCOUNT || '111111111111', // if you want to specify

    region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
    tags: {},

    dlqRedrive: {
        queue: {
            // 'KMS' creates a customer managed key for both queues
            encryption: 'SQS_MANAGED',
            retentionDays: 4,
            // Longer than the source retention: the enqueue timestamp is kept when a message moves to the DLQ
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
            // notificationEmail: 'ops@example.com',
        },
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
