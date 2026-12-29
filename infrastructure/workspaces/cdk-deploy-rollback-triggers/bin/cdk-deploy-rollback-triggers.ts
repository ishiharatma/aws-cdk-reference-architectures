#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { pascalCase } from 'change-case-commonjs';
import { Environment } from '@common/parameters/environments';
import { params } from 'parameters/environments';
import { validateDeployment } from '@common/helpers/validate-deployment';
import 'parameters'; // registers dev-params into `params` as a side effect

import { resolveCanarySettings } from 'lib/canary-settings';
import { CdkDeployRollbackTriggersStage } from 'lib/stages/cdk-deploy-rollback-triggers-stage';

const app = new cdk.App();

// Get environment (specified in cdk.json context or at runtime with --context)
const pjName: string = process.env.PROJECT || app.node.tryGetContext('project');
const envName: Environment =
  (process.env.ENV as Environment) || app.node.tryGetContext('env') || Environment.DEVELOPMENT;

const defaultEnv = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

if (!params[envName]) {
  throw new Error(`No parameters found for environment: ${envName}`);
}

const envParams = params[envName];

validateDeployment(pjName, envName, envParams.accountId);

// What this test deployment changes: -c failureMode=none|error|stop -c deployDelaySeconds=0-600
// -c revision=<text>. See README "Scenarios".
const canary = resolveCanarySettings({
  failureMode: app.node.tryGetContext('failureMode'),
  deployDelaySeconds: app.node.tryGetContext('deployDelaySeconds'),
  revision: app.node.tryGetContext('revision'),
});

// Since it is a test, it can be deleted
const isTerminationProtection = false;

const stage = new CdkDeployRollbackTriggersStage(
  app,
  `CdkDeployRollbackTriggers${pascalCase(envName)}`,
  {
    project: pjName,
    environment: envName,
    env: defaultEnv,
    terminationProtection: isTerminationProtection,
    params: envParams,
    canary,
  }
);

// --------------------------------- Tagging  -------------------------------------
cdk.Tags.of(stage).add('Project', pjName);
cdk.Tags.of(stage).add('Environment', envName);
cdk.Tags.of(stage).add('ManagedBy', 'CDK');
