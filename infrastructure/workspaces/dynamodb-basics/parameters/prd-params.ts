import { params, EnvParams } from 'parameters/environments';
import { Environment } from "@common/parameters/environments";

/**
 * Production Environment Parameters (example)
 *
 * Production tables must survive mistakes: deletion protection on, retained when the stack is deleted,
 * the full 35-day point-in-time recovery window and a customer managed key.
 */
const prdParams: EnvParams = {
    // accountId: '111111111111', // set to your production account to block deployments to the wrong account

    region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
    tags: {},

    dynamodb: {
        billing: { mode: 'onDemand' },
        encryption: 'customerManaged',
        pointInTimeRecovery: true,
        recoveryPeriodInDays: 35,
        deletionProtection: true,
        retainOnDelete: true,
        contributorInsights: true,
        ttlAttributeName: 'expiresAt',
        orderTtlDays: 365,
        grantMode: 'fineGrained',
        logRetentionDays: 90,
    },
};

// Register in the params object
params[Environment.PRODUCTION] = prdParams;
