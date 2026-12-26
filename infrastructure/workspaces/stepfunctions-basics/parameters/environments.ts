import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { StepFunctionsBasicsParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly orderFlow: StepFunctionsBasicsParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
