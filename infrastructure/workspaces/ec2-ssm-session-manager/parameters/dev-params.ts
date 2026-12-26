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

    sessionManager: {
        vpcCidr: '10.30.0.0/24',
        // Interface endpoints are billed per AZ: 1 AZ keeps the sample cheap
        maxAzs: 1,
        instanceType: 't4g.nano',
        rootVolumeSizeGiB: 8,
        detailedMonitoring: false,
        // Set to true for production instances
        disableApiTermination: false,
        session: {
            // Set to false when SSM-SessionManagerRunShell already exists in the account/Region
            createPreferencesDocument: true,
            idleSessionTimeoutMinutes: 20,
            maxSessionDurationMinutes: 60,
            logRetentionDays: 90,
            encryptSessionData: true,
            linuxShellProfile: 'cd ~ && exec bash',
        },
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
