import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { S3EventBatchParams } from 'lib/types';
import { BatchServerConstruct } from 'lib/constructs/batch-server-construct';
import { BatchTriggerConstruct } from 'lib/constructs/batch-trigger-construct';
import { BatchWorkflowConstruct } from 'lib/constructs/batch-workflow-construct';

/** Props for {@link S3EventStepfunctionsBatchStack}. */
export interface S3EventStepfunctionsBatchStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
    readonly isAutoDeleteObject: boolean;
}

/**
 * A file arriving in S3 starts a batch on a resident batch server:
 * S3 (EventBridge notifications) -> EventBridge rule -> Step Functions -> Run Command on EC2.
 */
export class S3EventStepfunctionsBatchStack extends cdk.Stack {
    /** Creates the bucket, the batch server, the workflow, the trigger and the alarm topic. */
    constructor(scope: Construct, id: string, props: S3EventStepfunctionsBatchStackProps) {
        super(scope, id, props);
        const p = props.params.s3EventBatch;
        validateParams(p);
        const prefix = `${props.project}-${props.environment}`;
        const logRetention = p.logRetentionDays as logs.RetentionDays;

        const accessLogBucket = new s3.Bucket(this, 'AccessLogBucket', {
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            encryption: s3.BucketEncryption.S3_MANAGED,
            enforceSSL: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
            autoDeleteObjects: props.isAutoDeleteObject,
            lifecycleRules: [{ expiration: cdk.Duration.days(30) }],
        });
        const bucket = new s3.Bucket(this, 'DataBucket', {
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            encryption: s3.BucketEncryption.S3_MANAGED,
            enforceSSL: true,
            versioned: true,
            // Object Created events go to EventBridge; no S3 notification configuration per consumer is needed.
            eventBridgeEnabled: true,
            serverAccessLogsBucket: accessLogBucket,
            serverAccessLogsPrefix: 'data-bucket/',
            removalPolicy: cdk.RemovalPolicy.DESTROY,
            autoDeleteObjects: props.isAutoDeleteObject,
            lifecycleRules: [{ noncurrentVersionExpiration: cdk.Duration.days(30) }],
        });

        const topicKey = new kms.Key(this, 'AlarmTopicKey', {
            alias: `alias/${prefix}-batch-alarm-topic`,
            description: 'Encrypts the batch alarm topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        topicKey.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarms',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                resources: ['*'],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        const topic = new sns.Topic(this, 'AlarmTopic', {
            topicName: `${prefix}-batch-alarms`,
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

        const server = new BatchServerConstruct(this, 'BatchServer', {
            prefix,
            vpcCidr: p.vpcCidr,
            availabilityZone: p.availabilityZone,
            instanceType: p.instanceType,
            bucket,
            inboundPrefix: p.inboundPrefix,
            outputPrefix: p.outputPrefix,
            commandTimeoutSeconds: p.commandTimeoutSeconds,
            logRetention,
        });

        const workflow = new BatchWorkflowConstruct(this, 'BatchWorkflow', {
            prefix,
            instanceId: server.instanceId,
            documentName: server.documentName,
            commandLogGroup: server.commandLogGroup,
            deliveryTimeoutSeconds: p.deliveryTimeoutSeconds,
            pollIntervalSeconds: p.pollIntervalSeconds,
            executionTimeoutMinutes: p.executionTimeoutMinutes,
            logRetention,
        });

        new BatchTriggerConstruct(this, 'BatchTrigger', {
            prefix,
            bucket,
            inboundPrefix: p.inboundPrefix,
            stateMachine: workflow.stateMachine,
            maxEventAgeMinutes: p.maxEventAgeMinutes,
            expectedArrivalHours: p.expectedArrivalHours,
            topic,
        });

        new cdk.CfnOutput(this, 'DataBucketName', { value: bucket.bucketName });
        new cdk.CfnOutput(this, 'InboundPrefix', { value: p.inboundPrefix });
        new cdk.CfnOutput(this, 'StateMachineArn', { value: workflow.stateMachine.stateMachineArn });
        new cdk.CfnOutput(this, 'BatchInstanceId', { value: server.instanceId });
    }
}

/** Reject parameters that would start batches for the batch's own output or never finish waiting. */
function validateParams(p: S3EventBatchParams): void {
    const prefixPattern = /^[A-Za-z0-9!_.*()=-]+(\/[A-Za-z0-9!_.*()=-]+)*\/$/;
    for (const [name, value] of [['inboundPrefix', p.inboundPrefix], ['outputPrefix', p.outputPrefix]] as const) {
        if (!prefixPattern.test(value)) {
            throw new Error(`s3EventBatch.${name}: a relative prefix ending with / is required (got ${value})`);
        }
    }
    if (p.outputPrefix.startsWith(p.inboundPrefix) || p.inboundPrefix.startsWith(p.outputPrefix)) {
        throw new Error('s3EventBatch.outputPrefix must not overlap inboundPrefix, or the batch output would start new batches');
    }
    if (p.pollIntervalSeconds < 5 || p.pollIntervalSeconds > 300) {
        throw new Error('s3EventBatch.pollIntervalSeconds: 5 to 300 seconds');
    }
    for (const [name, value] of [['deliveryTimeoutSeconds', p.deliveryTimeoutSeconds], ['commandTimeoutSeconds', p.commandTimeoutSeconds]] as const) {
        if (value < 30 || value > 172800) {
            throw new Error(`s3EventBatch.${name}: 30 to 172800 seconds (the Run Command limits)`);
        }
    }
    if (p.executionTimeoutMinutes * 60 <= p.deliveryTimeoutSeconds + p.commandTimeoutSeconds) {
        throw new Error('s3EventBatch.executionTimeoutMinutes must be longer than deliveryTimeoutSeconds plus commandTimeoutSeconds');
    }
    if (p.maxEventAgeMinutes < 1 || p.maxEventAgeMinutes > 1440) {
        throw new Error('s3EventBatch.maxEventAgeMinutes: 1 to 1440 minutes');
    }
}
