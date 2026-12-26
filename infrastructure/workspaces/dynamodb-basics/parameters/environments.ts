import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { DynamoDbBasicsParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly dynamodb: DynamoDbBasicsParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
