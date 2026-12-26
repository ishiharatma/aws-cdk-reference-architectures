import { params, EnvParams } from 'parameters/environments';
import { Environment } from "@common/parameters/environments";

/**
 * Development Environment Parameters
 */
const devParams: EnvParams = {
    // Account ID
    //accountId: process.env.CDK_DEFAULT_ACCOUNT || '111111111111', // if you want to specify

    region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1',
    tags: {},

    sharedStorage: {
        network: {
            vpcCidr: '10.30.0.0/16',
            maxAzs: 2,
        },
        fileSystem: {
            transitionToIaDays: 30,
            transitionBackOnAccess: true,
            enableAutomaticBackups: true,
            throughputMode: 'elastic',
            // Sample data only. Set to false for anything you want to keep after `cdk destroy`.
            destroyOnRemoval: true,
        },
        accessPoint: {
            path: '/lambda',
            uid: 1001,
            gid: 1001,
            permissions: '750',
        },
        function: {
            mountPath: '/mnt/shared',
            memorySize: 256,
            timeoutSeconds: 30,
        },
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
