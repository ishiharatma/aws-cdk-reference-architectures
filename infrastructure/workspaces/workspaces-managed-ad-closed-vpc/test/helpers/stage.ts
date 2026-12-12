import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { referenceAptMirror, referenceAptVerification } from 'parameters/reference-design';
import { WorkspacesManagedAdClosedVpcStage } from 'lib/stages/workspaces-managed-ad-closed-vpc-stage';
import { AptMirrorStack } from 'lib/stacks/apt-mirror-stack';
import { AptVerificationStack } from 'lib/stacks/apt-verification-stack';
import { SYNC_AMI_PARAMETER } from 'lib/constructs/apt-mirror';
import { NAT_AMI_PARAMETER, WINDOWS_AMI_PARAMETER } from 'lib/constructs/apt-verification';
import '../parameters';
// Same feature flags as `cdk synth` (jest does not read cdk.json on its own).
import cdkJson from 'cdk.json';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'test';
export const envName: Environment = Environment.TEST;

/** Test-environment parameters. */
export function testParams(): EnvParams {
  const base = params[envName];
  if (!base) {
    throw new Error(`No parameters found for environment: ${envName}`);
  }
  return base;
}

/**
 * Pinned AMI lookups of the verification stack (`cachedInContext`), so that templates hold a
 * valid-looking AMI ID instead of `dummy-value-for-...`, which synth-time validation rejects.
 */
const amiContext: Record<string, string> = Object.fromEntries(
  [NAT_AMI_PARAMETER, WINDOWS_AMI_PARAMETER, SYNC_AMI_PARAMETER].map((name, index) => [
    `ssm:account=${testEnv.account}:parameterName=${name}:region=${testEnv.region}`,
    `ami-0000000000000000${index}`,
  ])
);

/** App with the cdk.json context (feature flags). */
export function newApp(): cdk.App {
  return new cdk.App({ context: { ...cdkJson.context, ...amiContext } });
}

/** The stage wired the same way as bin/, with optional parameter overrides. */
export function buildStage(
  options: { app?: cdk.App; overrides?: Partial<EnvParams> } = {}
): WorkspacesManagedAdClosedVpcStage {
  return new WorkspacesManagedAdClosedVpcStage(options.app ?? newApp(), 'Test', {
    project: projectName,
    environment: envName,
    env: testEnv,
    terminationProtection: false,
    isAutoDeleteObject: true,
    params: { ...testParams(), ...options.overrides },
  });
}

/** Overrides that turn the optional apt mirror stack on. */
export const aptMirrorEnabled: Partial<EnvParams> = {
  aptMirror: { ...referenceAptMirror, enabled: true },
};

/** Overrides that turn on the apt mirror and its EC2 verification stack. */
export const aptVerificationEnabled: Partial<EnvParams> = {
  ...aptMirrorEnabled,
  aptVerification: { ...referenceAptVerification, enabled: true },
};

/** The verification stack of a stage built with {@link aptVerificationEnabled}. */
export function requireAptVerification(
  stage: WorkspacesManagedAdClosedVpcStage
): AptVerificationStack {
  if (!stage.aptVerification) {
    throw new Error('apt verification stack is not enabled in this stage');
  }
  return stage.aptVerification;
}

/** The apt mirror stack of a stage built with {@link aptMirrorEnabled}. */
export function requireAptMirror(stage: WorkspacesManagedAdClosedVpcStage): AptMirrorStack {
  if (!stage.aptMirror) {
    throw new Error('apt mirror stack is not enabled in this stage');
  }
  return stage.aptMirror;
}

/** Templates of every stack in the stage. */
export function templates(stage: WorkspacesManagedAdClosedVpcStage): Record<string, Template> {
  return {
    network: Template.fromStack(stage.network),
    directory: Template.fromStack(stage.directory),
    workspaces: Template.fromStack(stage.workspaces),
    usageReport: Template.fromStack(stage.usageReport),
    ...(stage.aptMirror ? { aptMirror: Template.fromStack(stage.aptMirror) } : {}),
    ...(stage.aptVerification
      ? { aptVerification: Template.fromStack(stage.aptVerification) }
      : {}),
  };
}
