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

    presignedUpload: {
        // The front end that uploads. For a local test page use e.g. 'http://localhost:5173'.
        allowedOrigin: 'https://app.example.com',
        allowedContentTypes: ['image/png', 'image/jpeg', 'application/pdf'],
        // 10 MiB. A single presigned POST can carry up to 5 GB; larger files need multipart upload.
        maxUploadBytes: 10 * 1024 * 1024,
        // 5 minutes: enough for the browser to start the upload right after asking for it
        presignExpirySeconds: 300,
        unprocessedExpirationDays: 3,
        abortIncompleteMultipartUploadDays: 1,
        apiRateLimit: 10,
        apiBurstLimit: 20,
        logRetentionDays: 14,
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
