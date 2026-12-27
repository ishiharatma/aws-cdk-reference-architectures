import { Environment, EnvironmentConfig  } from "@common/parameters/environments";

/**
 * Environment parameters type. This pattern needs nothing beyond the common
 * environment settings, so it is an alias of EnvironmentConfig.
 */
export type EnvParams = EnvironmentConfig;

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};