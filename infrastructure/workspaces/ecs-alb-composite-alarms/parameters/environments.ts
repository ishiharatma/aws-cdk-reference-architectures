import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { EcsAlbCompositeAlarmsParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly compositeAlarms: EcsAlbCompositeAlarmsParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
