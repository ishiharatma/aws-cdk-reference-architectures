import { params, EnvParams } from 'parameters/environments';
import { Environment } from "@common/parameters/environments";

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    rdsBackupReplication: {
        // DR Region (Osaka) that receives the replicated automated backups
        destinationRegion: 'ap-northeast-3',
        vpcCidr: '10.40.0.0/16',
        availabilityZones: ['ap-northeast-1a', 'ap-northeast-1c'],
        instanceType: 't4g.micro',
        backupRetentionDays: 7,
        replicationRetentionDays: 7,
        // Sample monitoring values: tune them to the RPO of the workload
        checkIntervalMinutes: 15,
        unhealthyChecks: 4,
        maxLagMinutes: 60,
        maxSourceAgeMinutes: 30,
        notificationEmail: 'ops@example.com',
    },
};

// Register in the params object
params[Environment.TEST] = testParams;
