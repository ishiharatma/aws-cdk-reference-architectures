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

    orderFlow: {
        logging: {
            // ALL while learning: every state transition is visible in CloudWatch Logs.
            // Production usually uses ERROR (see README).
            level: 'ALL',
            includeExecutionData: true,
            retentionDays: 14,
        },
        tracingEnabled: true,
        executionTimeoutMinutes: 5,
        confirmationWaitSeconds: 10,
        mapMaxConcurrency: 5,
        lambdaRetry: { maxAttempts: 3, intervalSeconds: 2, backoffRate: 2, maxDelaySeconds: 10 },
        dynamoRetry: { maxAttempts: 5, intervalSeconds: 1, backoffRate: 2, maxDelaySeconds: 8 },
        // notificationEmail: 'ops@example.com',
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
