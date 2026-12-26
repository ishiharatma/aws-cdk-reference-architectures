import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { SqsLambdaDlqRedriveParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly dlqRedrive: SqsLambdaDlqRedriveParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
