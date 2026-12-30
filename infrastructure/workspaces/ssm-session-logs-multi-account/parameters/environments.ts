import { Environment, EnvironmentConfig } from '@common/parameters/environments';
import { SessionLogsParams } from 'lib/types';

/** Environment parameters type */
export interface EnvParams extends EnvironmentConfig {
  readonly sessionLogs: SessionLogsParams;
}

/** Parameters of each environment, registered by the `<env>-params.ts` files */
export const params: Partial<Record<Environment, EnvParams>> = {};
