/**
 * Stage throttling (token bucket applied to every route of the `$default` stage).
 */
export interface StageThrottleParams {
    /** Steady-state requests per second */
    readonly rateLimit: number;
    /** Burst capacity (bucket size) */
    readonly burstLimit: number;
}

/**
 * CORS settings for the browser SPA that calls the API.
 */
export interface CorsParams {
    /** Allowed origins. Never use '*' together with an Authorization header in production. */
    readonly allowOrigins: string[];
    /** How long the browser may cache the preflight response, in seconds */
    readonly maxAgeSeconds: number;
}

/**
 * Parameters for the HTTP API + Cognito JWT authorizer pattern.
 */
export interface HttpApiJwtParams {
    /** Callback URLs of the SPA (Hosted UI / managed login redirects here with the authorization code) */
    readonly callbackUrls: string[];
    /** Logout URLs of the SPA */
    readonly logoutUrls: string[];
    /** Prefix of the Cognito domain (`<prefix>.auth.<region>.amazoncognito.com`); must be unique in the Region */
    readonly cognitoDomainPrefix: string;
    /** Access token lifetime in minutes (5 to 1440) */
    readonly accessTokenValidityMinutes: number;
    /** Refresh token lifetime in days */
    readonly refreshTokenValidityDays: number;
    readonly cors: CorsParams;
    readonly throttle: StageThrottleParams;
    /** Retention of the access log group and the function log groups, in days */
    readonly logRetentionDays: number;
}
