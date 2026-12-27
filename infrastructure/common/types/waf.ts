// VPC configuration
/** WAF settings: either an existing Web ACL ARN or a configuration to create one. */
export interface WafConfig {
    /** Existing WAF WebAcl ARN (if not creating a new one) */
    readonly existingWafArn?: string;
    /** WAF creation configuration (if creating a new one) */
    readonly createConfig?: WafCreateConfig;
}

/** Settings used when creating a new Web ACL. */
export interface WafCreateConfig {
    readonly enabledLogging: boolean;
}