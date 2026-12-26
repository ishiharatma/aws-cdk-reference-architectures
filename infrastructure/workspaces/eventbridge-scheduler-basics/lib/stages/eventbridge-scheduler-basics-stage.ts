import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { EventBridgeSchedulerBasicsStack } from 'lib/stacks/eventbridge-scheduler-basics-stack';

/** Props for {@link EventBridgeSchedulerBasicsStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * EventBridge Scheduler basics stage: one stack with the schedules, their targets and the DLQ alarms.
 */
export class EventBridgeSchedulerBasicsStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new EventBridgeSchedulerBasicsStack(this, 'EventBridgeSchedulerBasics', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-eventbridge-scheduler-basics`,
            description: 'EventBridge Scheduler basics: cron/rate/at schedules, schedule group, retry policy, DLQ and universal target',
        });
    }
}
