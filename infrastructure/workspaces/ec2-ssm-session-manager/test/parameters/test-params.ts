import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    sessionManager: {
        vpcCidr: '10.30.0.0/24',
        maxAzs: 1,
        instanceType: 't4g.nano',
        rootVolumeSizeGiB: 8,
        detailedMonitoring: false,
        disableApiTermination: false,
        session: {
            createPreferencesDocument: true,
            idleSessionTimeoutMinutes: 20,
            maxSessionDurationMinutes: 60,
            logRetentionDays: 90,
            encryptSessionData: true,
            linuxShellProfile: 'cd ~ && exec bash',
        },
    },
};

params[Environment.TEST] = testParams;
