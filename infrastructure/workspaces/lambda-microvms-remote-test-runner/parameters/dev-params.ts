import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Development Environment Parameters
 */
const devParams: EnvParams = {
  region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
  tags: {},
  microvm: {
    // AWS-managed al2023 base image (aws lambda-microvms list-managed-microvm-images, ap-northeast-1)
    baseImageArn: 'arn:aws:lambda:ap-northeast-1:aws:microvm-image:al2023-1',
    baseImageVersion: '1',
    // 2 vCPU baseline, bursts to 8 vCPU / 16 GiB.
    memoryMiB: 4096,
  },
  session: {
    maxIdleMinutes: 10,
    suspendedHours: 7,
    maxDurationHours: 8,
  },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
