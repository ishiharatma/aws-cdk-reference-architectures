import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

/** Props for {@link EcsEventNotificationsConstruct}. */
export interface EcsEventNotificationsConstructProps {
    /** Cluster ARN the events are limited to */
    readonly clusterArn: string;
    /** Topic that receives the notifications */
    readonly topic: sns.ITopic;
    /** Queue that receives events EventBridge could not deliver */
    readonly deadLetterQueue: sqs.IQueue;
}

/**
 * ECS service events that a metric alarm cannot see.
 *
 * A task that never starts (image pull failure, no capacity, placement constraint) never registers in the
 * target group, so the ALB metrics only show it as "fewer healthy targets". The ECS service action events
 * say why, as soon as ECS gives up on a placement.
 */
export class EcsEventNotificationsConstruct extends Construct {
    /** Creates the EventBridge rules. */
    constructor(scope: Construct, id: string, props: EcsEventNotificationsConstructProps) {
        super(scope, id);

        const target = (summary: string): targets.SnsTopic =>
            new targets.SnsTopic(props.topic, {
                deadLetterQueue: props.deadLetterQueue,
                retryAttempts: 3,
                message: events.RuleTargetInput.fromMultilineText(
                    [
                        summary,
                        `Event: ${events.EventField.fromPath('$.detail.eventName')}`,
                        // Not every service action carries a reason; the line is then empty.
                        `Reason: ${events.EventField.fromPath('$.detail.reason')}`,
                        `Cluster: ${events.EventField.fromPath('$.detail.clusterArn')}`,
                        `Resources: ${events.EventField.fromPath('$.resources')}`,
                        `Time: ${events.EventField.time}`,
                    ].join('\n'),
                ),
            });

        // WARN/ERROR service action events: SERVICE_TASK_START_IMPEDED, SERVICE_TASK_PLACEMENT_FAILURE,
        // SERVICE_DAEMON_PLACEMENT_CONSTRAINT_VIOLATED, SERVICE_TASK_CONFIGURATION_FAILURE, etc.
        new events.Rule(this, 'ServiceActionRule', {
            description: 'Notify ECS service action events of type WARN or ERROR',
            eventPattern: {
                source: ['aws.ecs'],
                detailType: ['ECS Service Action'],
                detail: {
                    clusterArn: [props.clusterArn],
                    eventType: ['WARN', 'ERROR'],
                },
            },
            targets: [target('ECS could not keep the service at its desired count.')],
        });

        // Deployment failures (including the deployment circuit breaker rolling back).
        new events.Rule(this, 'DeploymentFailureRule', {
            description: 'Notify failed ECS deployments',
            eventPattern: {
                source: ['aws.ecs'],
                detailType: ['ECS Deployment State Change'],
                detail: {
                    clusterArn: [props.clusterArn],
                    eventName: ['SERVICE_DEPLOYMENT_FAILED'],
                },
            },
            targets: [target('An ECS deployment failed and was rolled back if the circuit breaker is enabled.')],
        });
    }
}
