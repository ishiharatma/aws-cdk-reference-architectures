import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { CloudWatchBasicsParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly cloudWatchBasics: CloudWatchBasicsParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
