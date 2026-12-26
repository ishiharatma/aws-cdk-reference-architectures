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

    scheduler: {
        // Cron and at() schedules are evaluated in this time zone (daylight saving time is handled by Scheduler)
        timeZone: 'Asia/Tokyo',
        // 09:00 JST on weekdays, started somewhere within 15 minutes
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
        // Uncomment to publish a one-time reminder. The time must be in the future when you deploy.
        // oneTimeReminder: {
        //     at: '2027-01-15T10:00:00',
        //     message: 'Reminder from EventBridge Scheduler: review the monthly report.',
        // },
        // Uncomment to stop tagged instances at 21:00 JST on weekdays
        // stopInstances: {
        //     hour: 21,
        //     minute: 0,
        //     weekDay: 'MON-FRI',
        //     instanceIds: ['i-0123456789abcdef0'],
        //     tagKey: 'AutoStop',
        //     tagValue: 'true',
        // },
        // notificationEmail: 'ops@example.com',
    },
};

// Register in the params object
params[Environment.DEVELOPMENT] = devParams;
