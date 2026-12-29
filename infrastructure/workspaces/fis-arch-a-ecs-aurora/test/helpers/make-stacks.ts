import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { params } from 'parameters/environments';
import '../parameters';

import { BaseStack } from 'lib/stacks/base-stack';
import { AppStack } from 'lib/stacks/app-stack';
import { FisStack } from 'lib/stacks/fis-stack';

export const defaultEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'fis-chaos';
export const envName: Environment = Environment.TEST;

/**
 * Builds the scenario stacks in a new app for tests.
 * The default `appId` keeps the stack ids used by the existing snapshots.
 */
export function makeStacks(appId = 'Test') {
    const envParams = params[envName];
    if (!envParams) throw new Error(`No parameters found for environment: ${envName}`);
    const app = new cdk.App();

    const baseStack = new BaseStack(app, `${appId}Base`, {
        project: projectName,
        environment: envName,
        env: defaultEnv,
        isAutoDeleteObject: true,
        terminationProtection: false,
        vpcConfig: envParams.vpcConfig,
    });

    const appStack = new AppStack(app, `${appId}App`, {
        project: projectName,
        environment: envName,
        env: defaultEnv,
        isAutoDeleteObject: true,
        terminationProtection: false,
        vpc: baseStack.vpc,
        dbSecurityGroup: baseStack.dbSecurityGroup,
        auroraCluster: baseStack.auroraCluster,
        auroraSecret: baseStack.auroraSecret,
        cloudfrontManagedPrefixList: envParams.cloudfrontManagedPrefixList,
    });

    const fisStack = new FisStack(app, `${appId}Fis`, {
        project: projectName,
        environment: envName,
        env: defaultEnv,
        terminationProtection: false,
        ecsCluster: appStack.ecsCluster,
        ecsService: appStack.ecsService,
        alb: appStack.alb,
        auroraCluster: baseStack.auroraCluster,
        alarmEmail: envParams.alarmEmail,
    });

    cdk.Tags.of(app).add('Project', projectName);
    cdk.Tags.of(app).add('Environment', envName);

    return { app, baseStack, appStack, fisStack };
}
