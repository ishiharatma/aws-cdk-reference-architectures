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

    httpApiJwt: {
        // The SPA running locally (e.g. Vite). Add the real URL of the SPA for other environments.
        callbackUrls: ['http://localhost:5173/callback'],
        logoutUrls: ['http://localhost:5173/'],
        // Must be unique in the Region: change it before deploying
        cognitoDomainPrefix: 'example-dev-http-api-jwt',
        accessTokenValidityMinutes: 60,
        refreshTokenValidityDays: 30,
        cors: {
            allowOrigins: ['http://localhost:5173'],
            maxAgeSeconds: 600,
        },
        throttle: {
            rateLimit: 50,
            burstLimit: 100,
        },
        logRetentionDays: 14,
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
