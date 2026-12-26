import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { Ec2SsmSessionManagerParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly sessionManager: Ec2SsmSessionManagerParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
