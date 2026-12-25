import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { EcsEventNotificationsConstruct } from 'lib/constructs/ecs-event-notifications-construct';
import { SampleEcsServiceConstruct } from 'lib/constructs/sample-ecs-service-construct';
import { ServiceHealthAlarmsConstruct } from 'lib/constructs/service-health-alarms-construct';

/** Props for {@link EcsAlbCompositeAlarmsStack}. */
export interface EcsAlbCompositeAlarmsStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
    readonly isAutoDeleteObject: boolean;
}

/**
 * Sample ECS Fargate service behind an ALB, monitored with composite alarms.
 */
export class EcsAlbCompositeAlarmsStack extends cdk.Stack {
    /** Alarms that send notifications */
    public readonly notifyingAlarms: cdk.aws_cloudwatch.IAlarm[];

    /** Creates the topic, the sample service, its alarms and the ECS event notifications. */
    constructor(scope: Construct, id: string, props: EcsAlbCompositeAlarmsStackProps) {
        super(scope, id, props);
        const p = props.params.compositeAlarms;
        const prefix = `${props.project}-${props.environment}`;

        // CloudWatch alarms and EventBridge can publish to an encrypted topic only with a customer managed key
        // whose policy allows them (the AWS managed key for SNS cannot be shared with them).
        const topicKey = new kms.Key(this, 'AlarmTopicKey', {
            alias: `alias/${prefix}-alarm-topic`,
            description: 'Encrypts the alarm notification topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        for (const service of ['cloudwatch.amazonaws.com', 'events.amazonaws.com']) {
            topicKey.addToResourcePolicy(
                new iam.PolicyStatement({
                    sid: `AllowPublishFrom${service.split('.')[0]}`,
                    principals: [new iam.ServicePrincipal(service)],
                    actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                    resources: ['*'],
                    conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
                }),
            );
        }
        const topic = new sns.Topic(this, 'AlarmTopic', {
            topicName: `${prefix}-alarms`,
            displayName: `${prefix} alarms`,
            masterKey: topicKey,
            enforceSSL: true,
        });
        // `enforceSSL` creates a topic policy, which replaces the default policy that let this account's alarms
        // publish. Without this statement every alarm action fails with "not authorized to perform: SNS:Publish".
        topic.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsPublish',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['sns:Publish'],
                resources: [topic.topicArn],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        if (p.notificationEmail) {
            topic.addSubscription(new subscriptions.EmailSubscription(p.notificationEmail));
        }

        const eventDeadLetterQueue = new sqs.Queue(this, 'EventDeadLetterQueue', {
            queueName: `${prefix}-ecs-event-dlq`,
            encryption: sqs.QueueEncryption.SQS_MANAGED,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(14),
        });

        const sample = new SampleEcsServiceConstruct(this, 'Sample', {
            project: props.project,
            environment: props.environment,
            params: p.service,
            isAutoDeleteObject: props.isAutoDeleteObject,
        });

        const alarms = new ServiceHealthAlarmsConstruct(this, 'ServiceHealthAlarms', {
            alarmNamePrefix: prefix,
            serviceId: 'web',
            targets: [
                {
                    label: 'public',
                    loadBalancerFullName: sample.loadBalancerFullName,
                    targetGroupFullName: sample.targetGroupFullName,
                },
            ],
            availabilityZones: sample.availabilityZones,
            minTaskCount: p.service.desiredCount,
            scheduledUpGate: p.service.schedule
                ? { clusterName: sample.cluster.clusterName, serviceName: sample.service.serviceName }
                : undefined,
            thresholds: p.thresholds,
            topic,
            runbookUrl: p.runbookUrl,
        });
        this.notifyingAlarms = alarms.notifyingAlarms;

        new EcsEventNotificationsConstruct(this, 'EcsEventNotifications', {
            clusterArn: sample.cluster.clusterArn,
            topic,
            deadLetterQueue: eventDeadLetterQueue,
        });

        new cdk.CfnOutput(this, 'AlbDnsName', { value: sample.loadBalancer.loadBalancerDnsName });
        new cdk.CfnOutput(this, 'ClusterName', { value: sample.cluster.clusterName });
        new cdk.CfnOutput(this, 'ServiceName', { value: sample.service.serviceName });
        new cdk.CfnOutput(this, 'AlarmTopicArn', { value: topic.topicArn });
    }
}
