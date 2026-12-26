import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    fanout: {
        // 'FIFO' makes the topic and every queue FIFO (ordering per message group + deduplication)
        topicType: 'STANDARD',
        queues: {
            retentionDays: 4,
            // Longer than the source retention: the enqueue timestamp is kept when a message moves to the DLQ
            dlqRetentionDays: 14,
            maxReceiveCount: 3,
            visibilityTimeoutSeconds: 180,
        },
        filters: {
            orderEventTypePrefix: 'order.',
            highValueMinAmount: 100000,
            highValueCurrencies: ['JPY', 'USD'],
        },
        consumer: {
            enabled: true,
            timeoutSeconds: 30,
            batchSize: 10,
            logRetentionDays: 14,
        },
        alarms: {
            notificationEmail: 'ops@example.com',
        },
    },
};

params[Environment.TEST] = testParams;
