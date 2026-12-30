#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { pascalCase } from 'change-case-commonjs';
import { Environment } from '@common/parameters/environments';
import { validateDeployment } from '@common/helpers/validate-deployment';
import { params } from 'parameters/environments';
import 'parameters'; // registers dev-params into `params` as a side effect

import { SsmSessionLogsMultiAccountStage } from 'lib/stages/ssm-session-logs-multi-account-stage';

const app = new cdk.App();

// Get environment (specified in cdk.json context or at runtime with --context)
const pjName: string = process.env.PROJECT || app.node.tryGetContext('project');
const envName: Environment =
  (process.env.ENV as Environment) || app.node.tryGetContext('env') || Environment.DEVELOPMENT;

const envParams = params[envName];
if (!envParams) {
  throw new Error(`No parameters found for environment: ${envName}`);
}

// The profile must belong to the management account. The CDK CLI reaches the Log Archive account through the
// bootstrap roles there, which must trust the management account.
validateDeployment(pjName, envName, envParams.accountId);

// Since it is a sample, everything can be deleted. Set both the other way round for real audit logs.
const isAutoDeleteObject = true;
const isTerminationProtection = false;

const stage = new SsmSessionLogsMultiAccountStage(app, `SsmSessionLogsMultiAccount${pascalCase(envName)}`, {
  project: pjName,
  environment: envName,
  region: envParams.region ?? 'ap-northeast-1',
  terminationProtection: isTerminationProtection,
  isAutoDeleteObject,
  params: envParams.sessionLogs,
});

// --------------------------------- Tagging  -------------------------------------
cdk.Tags.of(stage).add('Project', pjName);
cdk.Tags.of(stage).add('Environment', envName);
cdk.Tags.of(stage).add('ManagedBy', 'CDK');
