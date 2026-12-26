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

    aurora: {
        vpcCidr: '10.30.0.0/16',
        maxAzs: 2,
        databaseName: 'appdb',
        // 0 = scale to zero (auto-pause) when idle. Use 0.5 or more when the first query must not wait for a resume.
        minCapacity: 0,
        // Cost ceiling of each instance: 2 ACU ~ 4 GiB of memory
        maxCapacity: 2,
        autoPauseMinutes: 10,
        // A reader doubles the minimum cost; dev runs the writer only
        withReader: false,
        backupRetentionDays: 1,
        // dev: deletable with the stack. Set true (and withReader: true) for production.
        deletionProtection: false,
        acuUtilizationAlarmPercent: 80,
        // notificationEmail: 'ops@example.com',
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
