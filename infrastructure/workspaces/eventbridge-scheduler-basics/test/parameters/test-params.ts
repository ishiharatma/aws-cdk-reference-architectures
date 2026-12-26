import { params, EnvParams } from 'parameters/environments';
import { Environment } from '@common/parameters/environments';

/**
 * Test Environment Parameters (every optional schedule is enabled so that the tests cover it)
 */
const testParams: EnvParams = {
    region: 'ap-northeast-1',
    tags: {},

    scheduler: {
        timeZone: 'Asia/Tokyo',
        dailyReport: {
            hour: 9,
            minute: 0,
            weekDay: 'MON-FRI',
            flexibleWindowMinutes: 15,
            retryAttempts: 3,
            maxEventAgeMinutes: 60,
        },
        heartbeat: {
            rateMinutes: 30,
            enabled: true,
        },
        oneTimeReminder: {
            at: '2027-01-15T10:00:00',
            message: 'Reminder from EventBridge Scheduler: review the monthly report.',
        },
        stopInstances: {
            hour: 21,
            minute: 0,
            weekDay: 'MON-FRI',
            instanceIds: ['i-0123456789abcdef0'],
            tagKey: 'AutoStop',
            tagValue: 'true',
        },
        notificationEmail: 'ops@example.com',
    },
};

params[Environment.TEST] = testParams;
