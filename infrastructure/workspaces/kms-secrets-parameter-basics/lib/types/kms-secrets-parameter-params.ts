/**
 * Parameters for the KMS + Secrets Manager + Parameter Store basics pattern.
 */
export interface KmsSecretsParameterParams {
    /** Automatic rotation period of the customer managed key, in days (90 to 2560). */
    readonly keyRotationPeriodDays: number;
    /** Waiting period before the key is deleted after `cdk destroy`, in days (7 to 30). */
    readonly keyPendingWindowDays: number;
    /**
     * When true, the key, the secret and the parameters are deleted with the stack (the key after
     * `keyPendingWindowDays`). Set to false in production so that data encrypted with the key stays readable.
     */
    readonly destroyOnRemoval: boolean;
    /** User name stored next to the generated password in the secret's JSON. Not a secret. */
    readonly secretUsername: string;
    /** Length of the generated password (Secrets Manager generates it; it never appears in the template). */
    readonly passwordLength: number;
    /** Value of the standard-tier String parameter (plain configuration such as a log level). */
    readonly logLevel: string;
    /**
     * When true, an advanced-tier String parameter is created (billed per parameter per month).
     * Advanced tier allows values up to 8 KB and parameter policies.
     */
    readonly createAdvancedParameter: boolean;
    /** Feature flags stored as JSON in the advanced-tier parameter. */
    readonly featureFlags: Record<string, boolean>;
    /**
     * When true, the Lambda function uses the AWS Parameters and Secrets Lambda Extension layer
     * (local HTTP cache on port 2773). When false, it calls the SDK and caches values in memory.
     */
    readonly useParamsAndSecretsExtension: boolean;
    /**
     * Optional name of a SecureString parameter created OUTSIDE CDK (CloudFormation cannot create SecureString),
     * for example with `aws ssm put-parameter --type SecureString --key-id alias/<project>-<env>-app-config`.
     * When set, the function is granted read access to it and decrypt access to this pattern's key.
     */
    readonly existingSecureStringParameterName?: string;
    /** Retention of the function's log group, in days. */
    readonly logRetentionDays: number;
}
