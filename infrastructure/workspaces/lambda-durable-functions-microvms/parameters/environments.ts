import { Environment, EnvironmentConfig } from '@common/parameters/environments';

/**
 * Durable workflow settings. `executionTimeoutDays` / `retentionDays` map to the function's
 * `DurableConfig`; changing them updates the function in place (no replacement).
 */
export interface WorkflowParams {
  /** Upper bound for one whole durable execution, in days (1-366). */
  readonly executionTimeoutDays: number;
  /** Days Lambda keeps the execution history after it closes (1-90). Billed as GB-month. */
  readonly retentionDays: number;
  /**
   * Per-invocation timeout of the durable function in seconds. Waits do not count toward it,
   * but resuming a suspended MicroVM and dispatching the apply phase run inside one step.
   */
  readonly invocationTimeoutSeconds: number;
}

/**
 * Timing of one sandbox job. All of it has to fit in one MicroVM lifetime
 * (`maximumDurationInSeconds`, at most 8 hours, counting running and suspended time), so the
 * stack rejects values whose sum does not.
 */
export interface JobParams {
  /** Time limit of the plan command inside the MicroVM, in minutes. */
  readonly planTimeoutMinutes: number;
  /**
   * How long the workflow waits for an approver, in minutes. The MicroVM stays suspended for
   * this long. Minutes (not hours) so a deploy verification can exercise the EXPIRED branch.
   */
  readonly approvalTimeoutMinutes: number;
  /** Time limit of the apply command inside the MicroVM, in minutes. */
  readonly applyTimeoutMinutes: number;
  /**
   * Interval of the in-VM agent's callback heartbeats, in seconds. The workflow treats three
   * missed heartbeats as a dead sandbox instead of waiting for the full command timeout.
   */
  readonly heartbeatIntervalSeconds: number;
}

/** The MicroVM image the jobs run in. */
export interface MicrovmParams {
  /**
   * AWS-managed base image ARN (`aws lambda-microvms list-managed-microvm-images`), for example
   * `arn:aws:lambda:ap-northeast-1:aws:microvm-image:al2023-1`.
   */
  readonly baseImageArn: string;
  /** Version of the base image. */
  readonly baseImageVersion: string;
  /** @default 'ARM_64' */
  readonly architecture?: string;
  /** Memory of each sandbox MicroVM, in MiB. @default 1024 */
  readonly minimumMemoryInMiB?: number;
}

/** REST API stage throttling. */
export interface ApiThrottleParams {
  readonly rateLimit: number;
  readonly burstLimit: number;
}

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
  readonly workflow: WorkflowParams;
  readonly job: JobParams;
  readonly microvm: MicrovmParams;
  readonly apiThrottle: ApiThrottleParams;
  /** E-mail addresses subscribed to operational alerts (failed executions, DLQ messages). */
  readonly alertEmails?: string[];
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
