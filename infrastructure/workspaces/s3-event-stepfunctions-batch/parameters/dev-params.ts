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

    s3EventBatch: {
        vpcCidr: '10.30.0.0/16',
        availabilityZone: 'ap-northeast-1a',
        instanceType: 't4g.micro',
        inboundPrefix: 'inbound/',
        outputPrefix: 'processed/',
        deliveryTimeoutSeconds: 600,
        commandTimeoutSeconds: 1800,
        pollIntervalSeconds: 30,
        executionTimeoutMinutes: 60,
        maxEventAgeMinutes: 60,
        logRetentionDays: 30,
        // expectedArrivalHours: 24, // alarm when no file arrived for 24 hours
        // notificationEmail: 'ops@example.com',
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
