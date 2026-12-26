import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    valkey: {
        vpcCidr: '10.40.0.0/16',
        maxAzs: 2,
        majorEngineVersion: '8',
        maxDataStorageGb: 1,
        maxEcpuPerSecond: 5000,
        snapshotRetentionDays: 1,
        dailySnapshotTime: '18:00',
        appUserName: 'app-user',
        appKeyPattern: 'app:*',
        storageAlarmPercent: 80,
        ecpuAlarmPercent: 80,
        retainOnDelete: false,
        notificationEmail: 'ops@example.com',
    },
};

params[Environment.TEST] = testParams;
