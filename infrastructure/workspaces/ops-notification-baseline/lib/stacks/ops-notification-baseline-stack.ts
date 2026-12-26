import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { OpsNotificationParams } from 'lib/types';
import { NotificationTopicConstruct } from 'lib/constructs/notification-topic-construct';
import { OpsEventRulesConstruct } from 'lib/constructs/ops-event-rules-construct';

/**
 * `home`: every notification for the region the workloads run in.
 * `global`: the us-east-1 copy, limited to the events that are delivered there only
 * (AWS Health events of global services, console sign-ins).
 */
export type OpsNotificationScope = 'home' | 'global';

/** Props for {@link OpsNotificationBaselineStack}. */
export interface OpsNotificationBaselineStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: OpsNotificationParams;
    readonly scope: OpsNotificationScope;
}

/**
 * Account-level operations notifications: EventBridge rules -> input transformer -> KMS-encrypted SNS topic,
 * with a dead-letter queue on every target and an alarm on that queue.
 */
export class OpsNotificationBaselineStack extends cdk.Stack {
    /** The notification topic of this region */
    public readonly notification: NotificationTopicConstruct;
    /** The rules of this region */
    public readonly eventRules: OpsEventRulesConstruct;

    /** Creates the topic and the rules. */
    constructor(scope: Construct, id: string, props: OpsNotificationBaselineStackProps) {
        super(scope, id, props);
        const p = props.params;
        const prefix = `${props.project}-${props.environment}`;

        this.notification = new NotificationTopicConstruct(this, 'Notification', {
            namePrefix: prefix,
            notificationEmail: p.notificationEmail,
        });

        const common = {
            namePrefix: prefix,
            topic: this.notification.topic,
            deadLetterQueue: this.notification.deadLetterQueue,
            health: p.health,
            rootSignIn: p.rootSignIn,
        };
        this.eventRules = new OpsEventRulesConstruct(
            this,
            'Rules',
            props.scope === 'global'
                ? common
                : {
                      ...common,
                      backupJobFailures: p.backupJobFailures,
                      acmCertificateExpiration: p.acmCertificateExpiration,
                      ec2InstanceStates: p.ec2InstanceStates,
                      rdsEventCategories: p.rdsEventCategories,
                      guardDutyMinSeverity: p.guardDutyMinSeverity,
                      securityHubCritical: p.securityHubCritical,
                  },
        );

        new cdk.CfnOutput(this, 'NotificationTopicArn', { value: this.notification.topic.topicArn });
        new cdk.CfnOutput(this, 'DeadLetterQueueUrl', { value: this.notification.deadLetterQueue.queueUrl });
    }
}
