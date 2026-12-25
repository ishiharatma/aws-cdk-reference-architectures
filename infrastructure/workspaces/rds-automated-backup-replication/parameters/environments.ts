import { Environment, EnvironmentConfig } from "@common/parameters/environments";
import { RdsBackupReplicationParams } from "lib/types";

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
    readonly rdsBackupReplication: RdsBackupReplicationParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
