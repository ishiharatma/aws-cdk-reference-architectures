import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { FailureMode } from 'lib/canary-settings';
import { CanaryAppStack } from 'lib/stacks/canary-app-stack';
import { buildStage } from '../helpers/stack';

/**
 * Suppressions, each with the reason it is accepted in this pattern.
 * Kept in the test (not in the stack) so that the stack stays a plain example.
 */
function applySuppressions(stack: CanaryAppStack): void {
  for (const id of ['CanaryRole', 'DeploymentDelayHandlerRole']) {
    const logGroupId = id.replace(/Role$/, 'LogGroup');
    const logGroup = stack.node.findChild(logGroupId).node.defaultChild as cdk.CfnResource;
    NagSuppressions.addResourceSuppressions(stack.node.findChild(id), [
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'The resource is the ARN of the function\'s own log group, which CloudFormation returns with a trailing ":*" so that the log streams Lambda creates at run time are covered.',
        appliesTo: [`Resource::<${stack.getLogicalId(logGroup)}.Arn>`],
      },
    ]);
  }
}

describe.each<FailureMode>(['none', 'error', 'stop'])(
  'CDK Nag AwsSolutions Pack (%s)',
  (failureMode) => {
    const app = new cdk.App();
    const stage = buildStage({ app, canary: { failureMode } });
    applySuppressions(stage.appStack);
    app.synth();

    test('alarms stack has no unsuppressed findings', () => {
      expect(formatNagFindings(nagFindings(stage.alarmsStack))).toBe('');
    });

    test('canary stack has no unsuppressed findings', () => {
      expect(formatNagFindings(nagFindings(stage.appStack))).toBe('');
    });
  }
);
