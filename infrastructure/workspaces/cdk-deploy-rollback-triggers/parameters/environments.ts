import { Environment, EnvironmentConfig } from '@common/parameters/environments';

/** Settings of the two alarms that `cdk deploy` is given as rollback triggers. */
export interface RollbackAlarmParams {
  /**
   * Errors alarm: number of 1-minute periods evaluated (and that must breach).
   * 1 turns ALARM as soon as one minute has a failed invocation.
   */
  readonly errorEvaluationPeriods: number;
  /**
   * Heartbeat alarm: number of consecutive 1-minute periods without an invocation before ALARM.
   * Missing data counts as breaching, so 3 means "no invocation for 3 minutes".
   * Values below 3 make the alarm flap on a 1-minute schedule.
   */
  readonly heartbeatEvaluationPeriods: number;
}

/**
 * Environment parameters type.
 *
 * What is being tested (failure mode, deployment delay, revision) is not here: it changes on every
 * test deployment, so it is passed as context on the command line (see `lib/canary-settings.ts`).
 */
export interface EnvParams extends EnvironmentConfig {
  readonly alarms: RollbackAlarmParams;
  /** Retention of the two Lambda log groups (a value CloudWatch Logs accepts). */
  readonly logRetentionDays: number;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
