import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { OpsNotificationBaselineStage } from 'lib/stages/ops-notification-baseline-stage';
import { OpsNotificationParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: OpsNotificationParams) => OpsNotificationParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, opsNotification: override(base.opsNotification) };
}

/** Build the stage (home stack and, by default, the us-east-1 stack) in a new app. */
export function buildStage(
    envParams: EnvParams = testParams(),
    region: string = testEnv.region,
    app: cdk.App = new cdk.App(),
): OpsNotificationBaselineStage {
    return new OpsNotificationBaselineStage(app, 'OpsNotificationBaselineTest', {
        project: projectName,
        environment: Environment.TEST,
        env: { account: testEnv.account, region },
        terminationProtection: false,
        params: envParams,
    });
}

/** The us-east-1 stack of a stage; fails the test when it was not created. */
export function globalStackOf(stage: OpsNotificationBaselineStage): cdk.Stack {
    if (!stage.globalStack) {
        throw new Error('The us-east-1 stack was not created');
    }
    return stage.globalStack;
}
