/**
 * Parameters for the S3 presigned URL upload pattern.
 */
export interface PresignedUploadParams {
    /**
     * The one browser origin allowed to call the API and to POST to the bucket (scheme + host [+ port]),
     * e.g. `https://app.example.com`. Used for both the HTTP API CORS and the bucket CORS rule.
     */
    readonly allowedOrigin: string;
    /** Content types a client may ask for. The presigned POST pins the exact one requested. */
    readonly allowedContentTypes: string[];
    /** Largest accepted object in bytes (enforced by the POST policy's content-length-range and again by the validator) */
    readonly maxUploadBytes: number;
    /** Lifetime of a presigned POST in seconds. Keep it short: it is a bearer token for one key. */
    readonly presignExpirySeconds: number;
    /** Objects left under `uploads/` (rejected or never processed) are deleted after this many days */
    readonly unprocessedExpirationDays: number;
    /** Incomplete multipart uploads are aborted after this many days */
    readonly abortIncompleteMultipartUploadDays: number;
    /** Steady-state request rate limit of the HTTP API stage (requests per second) */
    readonly apiRateLimit: number;
    /** Burst limit of the HTTP API stage */
    readonly apiBurstLimit: number;
    /** Retention of the Lambda and access log groups, in days (a value CloudWatch Logs accepts) */
    readonly logRetentionDays: number;
}
