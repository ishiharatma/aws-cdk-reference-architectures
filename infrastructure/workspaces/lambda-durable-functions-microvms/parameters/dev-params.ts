import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Development Environment Parameters
 */
const devParams: EnvParams = {
  region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
  tags: {},
  workflow: {
    executionTimeoutDays: 1,
    retentionDays: 7,
    invocationTimeoutSeconds: 300,
  },
  job: {
    planTimeoutMinutes: 10,
    approvalTimeoutMinutes: 60,
    applyTimeoutMinutes: 10,
    heartbeatIntervalSeconds: 30,
  },
  microvm: {
    // AWS-managed al2023 base image (aws lambda-microvms list-managed-microvm-images, ap-northeast-1)
    baseImageArn: 'arn:aws:lambda:ap-northeast-1:aws:microvm-image:al2023-1',
    baseImageVersion: '1',
  },
  apiThrottle: { rateLimit: 5, burstLimit: 10 },
  // alertEmails: ['ops@example.com'],
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
