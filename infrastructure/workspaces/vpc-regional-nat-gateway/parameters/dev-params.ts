import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Development Environment Parameters
 */
const devParams: EnvParams = {
  region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
  tags: {},

  network: {
    vpcCidr: '10.96.0.0/16',
    availabilityZones: ['ap-northeast-1a', 'ap-northeast-1c', 'ap-northeast-1d'],
    privateSubnetCidrMask: 22,
  },

  nat: {
    // 'auto' | 'fixedEip' | 'perAzEips'
    eipMode: 'auto',
    eipsPerAz: 1,
    maxDrainDurationSeconds: 120,
    retainEips: false,
  },

  logRetentionDays: 7,
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
