import { params, EnvParams } from 'parameters/environments';
import { Environment } from "@common/parameters/environments";

/**
 * Development Environment Parameters
 *
 * Development tables are cheap to lose: no deletion protection, removed with the stack,
 * a short point-in-time recovery window and the free AWS owned key.
 */
const devParams: EnvParams = {
    // Account ID
    //accountId: process.env.CDK_DEFAULT_ACCOUNT || '111111111111', // if you want to specify

    region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
    tags: {},

    dynamodb: {
        billing: { mode: 'onDemand', maxReadRequestUnits: 100, maxWriteRequestUnits: 100 },
        encryption: 'awsOwned',
        pointInTimeRecovery: true,
        recoveryPeriodInDays: 7,
        deletionProtection: false,
        retainOnDelete: false,
        contributorInsights: true,
        ttlAttributeName: 'expiresAt',
        orderTtlDays: 7,
        grantMode: 'fineGrained',
        logRetentionDays: 7,
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
