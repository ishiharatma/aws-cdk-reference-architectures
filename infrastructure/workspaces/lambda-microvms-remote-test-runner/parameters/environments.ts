import { Environment, EnvironmentConfig } from '@common/parameters/environments';

/** The MicroVM image that holds the repository's node_modules. */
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
  /**
   * Baseline memory in MiB. vCPU follows memory (2 GiB = 1 vCPU) and a MicroVM can burst to 4x.
   * Jest runs one worker per vCPU, so this is the main speed setting.
   */
  readonly memoryMiB: number;
}

/** Lifetime of one test session MicroVM (it is reused across runs). */
export interface SessionParams {
  /** Idle time after which the MicroVM suspends itself; the next request resumes it. */
  readonly maxIdleMinutes: number;
  /** How long a suspended session MicroVM is kept. */
  readonly suspendedHours: number;
  /** Upper bound of the session, running and suspended time together (at most 8 hours). */
  readonly maxDurationHours: number;
}

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
  readonly microvm: MicrovmParams;
  readonly session: SessionParams;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
