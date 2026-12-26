import { EnvironmentConfig } from "@common/parameters/environments";
import { PresignedUploadParams } from "lib/types";
import { Environment } from "@common/parameters/environments";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly presignedUpload: PresignedUploadParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
