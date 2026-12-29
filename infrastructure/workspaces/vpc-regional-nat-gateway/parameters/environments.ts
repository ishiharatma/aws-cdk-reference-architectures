import { Environment, EnvironmentConfig } from '@common/parameters/environments';

/**
 * How the Regional NAT Gateway gets its Elastic IPs.
 *
 * - `auto`: AWS allocates the EIPs and expands the gateway to every AZ that has a workload
 *   (automatic mode, the AWS-recommended default).
 * - `fixedEip`: one EIP created by this stack is given to the gateway, so the egress address
 *   can be allow-listed by a third party. AZ coverage stays automatic.
 * - `perAzEips`: `availabilityZoneAddresses` (manual mode). One or more EIPs per listed AZ;
 *   the gateway serves only the listed AZs and does not expand by itself.
 */
export type RegionalNatEipMode = 'auto' | 'fixedEip' | 'perAzEips';

/** Network settings. */
export interface NetworkParams {
  readonly vpcCidr: string;
  /**
   * AZ names, written out so that `availabilityZoneAddresses` can be checked at synthesis time.
   * In ap-northeast-1 new accounts get `a`, `c` and `d`.
   */
  readonly availabilityZones: string[];
  /** Size of each private subnet. */
  readonly privateSubnetCidrMask: number;
}

/** Regional NAT Gateway settings. */
export interface RegionalNatParams {
  readonly eipMode: RegionalNatEipMode;
  /**
   * EIPs per AZ in `perAzEips` mode (1-32 per AZ for a regional NAT gateway).
   * Each address adds 55,000 concurrent connections to one destination.
   */
  readonly eipsPerAz: number;
  /**
   * Seconds to wait before forcibly releasing an address that still has connections
   * (1-4000). `undefined` keeps the service default of 350 seconds.
   */
  readonly maxDrainDurationSeconds?: number;
  /** Keep the EIPs this stack creates when the stack is deleted (allow-listed addresses). */
  readonly retainEips: boolean;
}

/**
 * Environment parameters type
 */
export interface EnvParams extends EnvironmentConfig {
  readonly network: NetworkParams;
  readonly nat: RegionalNatParams;
  /** Retention of the VPC flow log group. */
  readonly logRetentionDays: number;
}

// Object to store parameters for each environment
export const params: Partial<Record<Environment, EnvParams>> = {};
