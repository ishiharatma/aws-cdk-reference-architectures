import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { EfsSharedStorageParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly sharedStorage: EfsSharedStorageParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
