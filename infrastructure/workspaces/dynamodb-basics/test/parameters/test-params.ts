import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    dynamodb: {
        billing: { mode: 'onDemand', maxReadRequestUnits: 100, maxWriteRequestUnits: 50 },
        encryption: 'awsOwned',
        pointInTimeRecovery: true,
        recoveryPeriodInDays: 7,
        deletionProtection: false,
        retainOnDelete: false,
        contributorInsights: false,
        ttlAttributeName: 'expiresAt',
        orderTtlDays: 7,
        grantMode: 'fineGrained',
        logRetentionDays: 7,
    },
};

params[Environment.TEST] = testParams;
