import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { EcsAlbCompositeAlarmsStack } from 'lib/stacks/ecs-alb-composite-alarms-stack';

/** Props for {@link EcsAlbCompositeAlarmsStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly isAutoDeleteObject: boolean;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * ECS + ALB composite alarms stage: one stack with the sample service and its alarms.
 */
export class EcsAlbCompositeAlarmsStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new EcsAlbCompositeAlarmsStack(this, 'EcsAlbCompositeAlarms', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            isAutoDeleteObject: props.isAutoDeleteObject,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-ecs-alb-composite-alarms`,
            description: 'Sample ECS Fargate service behind an ALB, monitored with composite alarms',
        });
    }
}
