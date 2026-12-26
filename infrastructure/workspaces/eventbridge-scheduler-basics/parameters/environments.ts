import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { SchedulerBasicsParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly scheduler: SchedulerBasicsParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
