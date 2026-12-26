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

    opsNotification: {
        // notificationEmail: 'ops@example.com',
        // Health events of global services and root sign-ins arrive in us-east-1 only
        globalRegionStack: true,
        health: { issues: true, scheduledChanges: true, accountNotifications: false },
        backupJobFailures: true,
        acmCertificateExpiration: true,
        // Disable (undefined) for Auto Scaling fleets, where instances are replaced by design
        ec2InstanceStates: ['stopped', 'terminated'],
        rdsEventCategories: ['failure', 'failover', 'low storage'],
        // 7.0-8.9 = High, 9.0-10.0 = Critical
        guardDutyMinSeverity: 7,
        // Enable once Security Hub is enabled in the account
        securityHubCritical: false,
        rootSignIn: true,
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
