import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    cloudWatchBasics: {
        metricNamespace: 'Example/CloudWatchBasics',
        logRetentionDays: 14,
        sampleErrorPercent: 10,
        alarms: {
            window: {
                periodMinutes: 5,
                evaluationPeriods: 3,
                datapointsToAlarm: 2,
            },
            errorsThreshold: 5,
            errorRatePercentThreshold: 20,
            durationAnomalyBandWidth: 2,
            errorLogLinesThreshold: 5,
            notificationEmail: 'ops@example.com',
        },
    },
};

params[Environment.TEST] = testParams;
