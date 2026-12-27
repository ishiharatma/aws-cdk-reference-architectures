/** Common tags applied to resources. */
export interface CommonTags {
    Environment: string;
    Project: string;
    Owner?: string;
    CostCenter?: string;
    Application?: string;
}
/** Deployment environment identifiers. */
export enum Environment {
    LOCAL = 'local',
    SANDBOX = 'sandbox',
    DEVELOPMENT = 'dev',
    TEST = 'test',
    STAGING = 'stg',
    PRODUCTION = 'prd',
}