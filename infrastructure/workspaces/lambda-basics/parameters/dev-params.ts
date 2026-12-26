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

    lambdaBasics: {
        // 128 MB is the default and the cheapest; raise it if the function is CPU bound (CPU scales with memory)
        memorySize: 256,
        // The default is 3 seconds. Set it a little above the real worst case, never "900 just in case".
        timeoutSeconds: 10,
        // Uncomment only if the account's concurrency limit is well above 10 (new accounts may have 10)
        // reservedConcurrentExecutions: 5,
        logRetentionDays: 14,
        applicationLogLevel: 'INFO',
        greeting: 'Hello from Lambda',
        asyncInvoke: {
            maxEventAgeSeconds: 3600,
            retryAttempts: 2,
        },
        alarms: {
            errorsThreshold: 1,
            throttlesThreshold: 1,
            periodMinutes: 5,
            // notificationEmail: 'ops@example.com',
        },
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
