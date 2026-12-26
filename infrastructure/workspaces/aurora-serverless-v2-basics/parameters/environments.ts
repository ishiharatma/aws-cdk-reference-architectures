import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { AuroraServerlessParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly aurora: AuroraServerlessParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
