import { params, EnvParams } from 'parameters/environments';
import { Environment } from "@common/parameters/environments";

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {

    region: 'ap-northeast-1',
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
params[Environment.TEST] = testParams;
