import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { CloudWatchBasicsStack } from 'lib/stacks/cloudwatch-alarms-dashboard-basics-stack';

/** Props for {@link CloudWatchBasicsStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * CloudWatch basics stage: one stack with a sample function, its alarms, a saved query and a dashboard.
 */
export class CloudWatchBasicsStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new CloudWatchBasicsStack(this, 'CloudWatchBasics', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-cloudwatch-alarms-dashboard-basics`,
            description: 'CloudWatch basics: metric, math, anomaly detection and log metric filter alarms, SNS actions, Logs Insights query and a dashboard',
        });
    }
}
