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

    kinesis: {
        stream: {
            // 'KMS' creates a customer managed key for the stream
            encryption: 'MANAGED',
            // PROVISIONED uses shardCount; ON_DEMAND ignores it
            capacityMode: 'ON_DEMAND',
            shardCount: 1,
            retentionHours: 24,
        },
        consumer: {
            timeoutSeconds: 60,
            memorySize: 256,
            batchSize: 100,
            maxBatchingWindowSeconds: 5,
            parallelizationFactor: 2,
            bisectBatchOnError: true,
            // 1 hour: a poison batch cannot hold a shard longer than this
            maxRecordAgeSeconds: 3600,
            retryAttempts: 3,
            // tumblingWindowSeconds: 60,
            logRetentionDays: 14,
        },
        alarms: {
            iteratorAgeMilliseconds: 60000,
            iteratorAgeEvaluationPeriods: 5,
            // notificationEmail: 'ops@example.com',
        },
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
