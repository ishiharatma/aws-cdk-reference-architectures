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

    compositeAlarms: {
        service: {
            vpcCidr: '10.20.0.0/16',
            availabilityZones: ['ap-northeast-1a', 'ap-northeast-1c'],
            containerImage: 'public.ecr.aws/nginx/nginx:stable-alpine',
            containerPort: 80,
            // 2 or more creates the AZ-skew alarms (one per AZ)
            desiredCount: 2,
            cpu: 256,
            memoryLimitMiB: 512,
            healthCheckPath: '/',
            // Uncomment to scale to zero outside business hours and gate the alarms by the schedule
            // schedule: {
            //     timeZone: 'Asia/Tokyo',
            //     startCron: 'cron(0 9 ? * MON-FRI *)',
            //     stopCron: 'cron(0 21 ? * MON-FRI *)',
            // },
        },
        // Sample values: tune them to each workload's traffic and recovery behaviour
        thresholds: {
            target5xxRatePercent: 10,
            target5xxMinimumRequests: 50,
            target5xxEvaluationPeriods: 2,
            elb5xxCount: 20,
            serviceDownMinutes: 2,
            unhealthyMinutes: 3,
            suppressAfterDownMinutes: 15,
            azSkewMinutes: 10,
            scheduledUpMinutes: 10,
        },
        // notificationEmail: 'ops@example.com',
        // runbookUrl: 'https://example.com/runbooks/web-service',
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
