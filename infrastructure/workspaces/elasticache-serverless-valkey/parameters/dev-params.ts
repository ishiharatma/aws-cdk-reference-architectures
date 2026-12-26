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

    valkey: {
        vpcCidr: '10.40.0.0/16',
        maxAzs: 2,
        majorEngineVersion: '8',
        // Cost ceilings: storage is billed per GB-hour, requests per ECPU. Both limits stop the bill from running away.
        maxDataStorageGb: 1,
        maxEcpuPerSecond: 5000,
        snapshotRetentionDays: 1,
        dailySnapshotTime: '18:00', // UTC = 03:00 JST
        appUserName: 'app-user',
        appKeyPattern: 'app:*',
        storageAlarmPercent: 80,
        ecpuAlarmPercent: 80,
        // dev: deleted with the stack. Set true for production.
        retainOnDelete: false,
        // notificationEmail: 'ops@example.com',
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
