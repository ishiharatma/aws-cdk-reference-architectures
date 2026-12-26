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

    cloudWatchBasics: {
        metricNamespace: 'Example/CloudWatchBasics',
        logRetentionDays: 14,
        // The sample function fails on purpose in about 1 of 10 invocations so that the alarms have something to show
        sampleErrorPercent: 10,
        alarms: {
            // 5-minute periods, ALARM when 2 of the last 3 periods breach (15-minute window)
            window: {
                periodMinutes: 5,
                evaluationPeriods: 3,
                datapointsToAlarm: 2,
            },
            errorsThreshold: 5,
            errorRatePercentThreshold: 20,
            durationAnomalyBandWidth: 2,
            errorLogLinesThreshold: 5,
            // notificationEmail: 'ops@example.com',
        },
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
