import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    kmsSecretsParameter: {
        keyRotationPeriodDays: 365,
        keyPendingWindowDays: 7,
        destroyOnRemoval: true,
        secretUsername: 'app_user',
        passwordLength: 32,
        logLevel: 'INFO',
        createAdvancedParameter: true,
        featureFlags: { newCheckout: false, darkMode: true },
        useParamsAndSecretsExtension: false,
        logRetentionDays: 14,
    },
};

params[Environment.TEST] = testParams;
