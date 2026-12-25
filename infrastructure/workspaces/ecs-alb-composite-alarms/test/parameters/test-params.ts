import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    compositeAlarms: {
        service: {
            vpcCidr: '10.20.0.0/16',
            availabilityZones: ['ap-northeast-1a', 'ap-northeast-1c'],
            containerImage: 'public.ecr.aws/nginx/nginx:stable-alpine',
            containerPort: 80,
            desiredCount: 2,
            cpu: 256,
            memoryLimitMiB: 512,
            healthCheckPath: '/',
        },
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
        notificationEmail: 'ops@example.com',
        runbookUrl: 'https://example.com/runbooks/web-service',
    },
};

params[Environment.TEST] = testParams;
