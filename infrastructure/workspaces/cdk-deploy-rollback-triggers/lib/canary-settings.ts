/**
 * What one test deployment changes, read from CDK context (`-c key=value`).
 *
 * These are not environment parameters: each scenario in the README deploys the same environment
 * several times with different values.
 */

/**
 * How the canary misbehaves after the deployment.
 *
 * - `none`: healthy. The function succeeds every minute.
 * - `error`: every invocation throws, so the Errors alarm goes to ALARM.
 * - `stop`: the schedule is disabled, so the function is no longer invoked. The Heartbeat alarm
 *   goes to ALARM only because it treats missing data as breaching.
 */
export const FAILURE_MODES = ['none', 'error', 'stop'] as const;
/** One of {@link FAILURE_MODES}. */
export type FailureMode = (typeof FAILURE_MODES)[number];

/** The deployment-delay custom resource sleeps at most this long (its function times out at 660 s). */
export const MAX_DEPLOY_DELAY_SECONDS = 600;

/** Values of one test deployment. */
export interface CanarySettings {
  readonly failureMode: FailureMode;
  /**
   * Seconds the deployment-delay custom resource sleeps after the canary has been updated.
   * Keeps the stack operation in progress long enough for an alarm to go to ALARM, the way a slow
   * ECS rolling update would. 0 finishes the operation as fast as CloudFormation can.
   */
  readonly deployDelaySeconds: number;
  /**
   * Free text written into the template. Change it to force a template change: `cdk deploy`
   * skips a stack whose template and rollback configuration have not changed, and an empty change
   * set does not update the rollback configuration either.
   */
  readonly revision: string;
}

/** Defaults: a healthy canary, no delay. */
export const DEFAULT_CANARY_SETTINGS: CanarySettings = {
  failureMode: 'none',
  deployDelaySeconds: 0,
  revision: 'v1',
};

/** Raw context values (strings on the command line, any type in cdk.json or tests). */
export interface RawCanarySettings {
  readonly failureMode?: unknown;
  readonly deployDelaySeconds?: unknown;
  readonly revision?: unknown;
}

/** Validate context values and fill in the defaults. Throws on a value that would not deploy. */
export function resolveCanarySettings(raw: RawCanarySettings = {}): CanarySettings {
  const failureMode = raw.failureMode ?? DEFAULT_CANARY_SETTINGS.failureMode;
  if (!FAILURE_MODES.includes(failureMode as FailureMode)) {
    throw new Error(
      `failureMode must be one of ${FAILURE_MODES.join(', ')}, got ${String(failureMode)}.`
    );
  }

  const delayRaw = raw.deployDelaySeconds ?? DEFAULT_CANARY_SETTINGS.deployDelaySeconds;
  const deployDelaySeconds = typeof delayRaw === 'string' ? Number(delayRaw) : delayRaw;
  if (
    typeof deployDelaySeconds !== 'number' ||
    !Number.isInteger(deployDelaySeconds) ||
    deployDelaySeconds < 0 ||
    deployDelaySeconds > MAX_DEPLOY_DELAY_SECONDS
  ) {
    throw new Error(
      `deployDelaySeconds must be a whole number from 0 to ${MAX_DEPLOY_DELAY_SECONDS}, got ${String(delayRaw)}.`
    );
  }

  const revision = String(raw.revision ?? DEFAULT_CANARY_SETTINGS.revision);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(revision)) {
    throw new Error(
      `revision must be 1-64 letters, digits, ".", "_" or "-", got ${JSON.stringify(revision)}.`
    );
  }

  return { failureMode: failureMode as FailureMode, deployDelaySeconds, revision };
}

/** Physical names shared by the two stacks, so that neither imports the other. */
export function canaryNames(project: string, environment: string) {
  const prefix = `${project}-${environment}-rollback-canary`;
  return {
    functionName: prefix,
    delayFunctionName: `${prefix}-delay`,
    ruleName: `${prefix}-schedule`,
    errorAlarmName: `${prefix}-errors`,
    heartbeatAlarmName: `${prefix}-heartbeat`,
  };
}
