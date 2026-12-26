import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { S3ReplicationLifecycleParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly s3ReplicationLifecycle: S3ReplicationLifecycleParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
