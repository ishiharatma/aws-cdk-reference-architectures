import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    aurora: {
        vpcCidr: '10.30.0.0/16',
        maxAzs: 2,
        databaseName: 'appdb',
        minCapacity: 0,
        maxCapacity: 2,
        autoPauseMinutes: 10,
        withReader: false,
        backupRetentionDays: 1,
        deletionProtection: false,
        acuUtilizationAlarmPercent: 80,
        notificationEmail: 'ops@example.com',
    },
};

params[Environment.TEST] = testParams;
