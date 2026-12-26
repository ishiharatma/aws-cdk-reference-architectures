import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { OpsNotificationBaselineStack } from 'lib/stacks/ops-notification-baseline-stack';

/** Region where AWS Health events of global services and console sign-ins are delivered. */
export const GLOBAL_EVENTS_REGION = 'us-east-1';

/** Props for {@link OpsNotificationBaselineStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * Operations notification baseline: one stack in the home region and, unless the home region is us-east-1,
 * one in us-east-1 for the events that are delivered there only.
 */
export class OpsNotificationBaselineStage extends cdk.Stage {
    /** Stack in the home region */
    public readonly homeStack: OpsNotificationBaselineStack;
    /** Stack in us-east-1, when created */
    public readonly globalStack?: OpsNotificationBaselineStack;

    /** Creates the stacks. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        const p = props.params.opsNotification;
        const homeRegion = props.env?.region;
        this.homeStack = new OpsNotificationBaselineStack(this, 'OpsNotificationBaseline', {
            project: props.project,
            environment: props.environment,
            params: p,
            scope: 'home',
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-ops-notification-baseline`,
            description: 'Account-level operations notifications (AWS Health, Backup, ACM, EC2, RDS, GuardDuty, sign-in)',
        });
        if (p.globalRegionStack && homeRegion !== GLOBAL_EVENTS_REGION) {
            this.globalStack = new OpsNotificationBaselineStack(this, 'OpsNotificationBaselineGlobal', {
                project: props.project,
                environment: props.environment,
                params: p,
                scope: 'global',
                env: { account: props.env?.account, region: GLOBAL_EVENTS_REGION },
                terminationProtection: props.terminationProtection,
                stackName: `${props.project}-${props.environment}-ops-notification-baseline-global`,
                description: 'us-east-1 operations notifications (AWS Health of global services, console sign-in)',
            });
        }
    }
}
