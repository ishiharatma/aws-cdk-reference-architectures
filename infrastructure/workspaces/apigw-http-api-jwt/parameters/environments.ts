import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { HttpApiJwtParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly httpApiJwt: HttpApiJwtParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
