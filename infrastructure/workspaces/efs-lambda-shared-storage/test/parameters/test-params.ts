import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    sharedStorage: {
        network: { vpcCidr: '10.30.0.0/16', maxAzs: 2 },
        fileSystem: {
            transitionToIaDays: 30,
            transitionBackOnAccess: true,
            enableAutomaticBackups: true,
            throughputMode: 'elastic',
            destroyOnRemoval: true,
        },
        accessPoint: { path: '/lambda', uid: 1001, gid: 1001, permissions: '750' },
        function: { mountPath: '/mnt/shared', memorySize: 256, timeoutSeconds: 30 },
    },
};

params[Environment.TEST] = testParams;
