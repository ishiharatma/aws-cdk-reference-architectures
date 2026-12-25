import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { S3EventBatchParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly s3EventBatch: S3EventBatchParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
