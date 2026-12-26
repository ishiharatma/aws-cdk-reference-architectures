import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { LambdaBasicsParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly lambdaBasics: LambdaBasicsParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
