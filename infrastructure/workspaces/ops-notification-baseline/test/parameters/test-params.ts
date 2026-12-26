import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    opsNotification: {
        notificationEmail: 'ops@example.com',
        globalRegionStack: true,
        health: { issues: true, scheduledChanges: true, accountNotifications: false },
        backupJobFailures: true,
        acmCertificateExpiration: true,
        ec2InstanceStates: ['stopped', 'terminated'],
        rdsEventCategories: ['failure', 'failover', 'low storage'],
        guardDutyMinSeverity: 7,
        securityHubCritical: false,
        rootSignIn: true,
    },
};

params[Environment.TEST] = testParams;
