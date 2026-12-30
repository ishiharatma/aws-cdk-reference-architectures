import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { buildMemberStack, buildStage } from 'test/helpers/stage';

describe('CDK Nag AwsSolutions Pack', () => {
  const stage = buildStage();
  // The StackSet carries this stack as a string, which cdk-nag cannot see into
  const member = buildMemberStack();
  NagSuppressions.addResourceSuppressions(member.node.findChild('InstancePolicy'), [
    {
      id: 'AwsSolutions-IAM5',
      reason: 'Session log object keys and stream names are not known in advance; DescribeLogGroups has no resource-level permissions.',
    },
  ]);

  const stacks: [string, cdk.Stack][] = [
    ...stage.node.children.filter((c): c is cdk.Stack => c instanceof cdk.Stack).map((s): [string, cdk.Stack] => [s.node.id, s]),
    ['MemberAccount', member],
  ];

  test.each(stacks)('%s: no unacknowledged findings', (_name, stack) => {
    expect(formatNagFindings(nagFindings(stack))).toBe('');
  });
});
