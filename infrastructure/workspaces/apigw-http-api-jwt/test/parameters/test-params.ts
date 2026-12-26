import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    httpApiJwt: {
        callbackUrls: ['https://app.example.com/callback'],
        logoutUrls: ['https://app.example.com/'],
        cognitoDomainPrefix: 'example-test-http-api-jwt',
        accessTokenValidityMinutes: 60,
        refreshTokenValidityDays: 30,
        cors: {
            allowOrigins: ['https://app.example.com'],
            maxAgeSeconds: 600,
        },
        throttle: {
            rateLimit: 50,
            burstLimit: 100,
        },
        logRetentionDays: 14,
    },
};

params[Environment.TEST] = testParams;
