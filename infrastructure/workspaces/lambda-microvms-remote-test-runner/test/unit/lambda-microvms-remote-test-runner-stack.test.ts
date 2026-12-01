import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  AGENT_PORT,
  listManifests,
} from 'lib/stacks/lambda-microvms-remote-test-runner-stack';
import { buildStack } from '../helpers/stack';

const template = Template.fromStack(buildStack());

describe('MicroVM image', () => {
  test('builds with internet egress, hooks on the agent port and elevated OS capabilities', () => {
    template.hasResourceProperties('AWS::Lambda::MicrovmImage', {
      Name: 'test-test-rtr-image',
      EgressNetworkConnectors: [
        {
          'Fn::Join': [
            '',
            Match.arrayWith([
              Match.stringLikeRegexp(':aws:network-connector:aws-network-connector:INTERNET_EGRESS$'),
            ]),
          ],
        },
      ],
      Hooks: Match.objectLike({
        Port: AGENT_PORT,
        MicrovmHooks: Match.objectLike({ Run: 'ENABLED' }),
        MicrovmImageHooks: Match.objectLike({ Ready: 'ENABLED', Validate: 'ENABLED' }),
      }),
      Resources: [{ MinimumMemoryInMiB: 4096 }],
      // The agent changes routing to keep test commands away from the metadata endpoint.
      AdditionalOsCapabilities: ['ALL'],
    });
  });

  test('execution role can only write the runner log group', () => {
    const policies = template.findResources('AWS::IAM::Policy', {
      Properties: { PolicyName: Match.stringLikeRegexp('^MicrovmExecutionRoleDefaultPolicy') },
    });
    const [policy] = Object.values(policies);
    const actions = policy.Properties.PolicyDocument.Statement.flatMap((s: { Action: string | string[] }) =>
      ([] as string[]).concat(s.Action)
    );
    expect(actions.every((a: string) => a.startsWith('logs:'))).toBe(true);
  });

  test('outputs what the client needs', () => {
    const outputs = Object.keys(template.toJSON().Outputs);
    expect(outputs).toEqual(
      expect.arrayContaining([
        'MicrovmImageArn',
        'MicrovmExecutionRoleArn',
        'MicrovmLogGroupName',
        'AgentPort',
        'SessionMaxIdleSeconds',
        'SessionSuspendedSeconds',
        'SessionMaxDurationSeconds',
      ])
    );
    template.hasOutput('SessionMaxIdleSeconds', { Value: '600' });
    template.hasOutput('SessionMaxDurationSeconds', { Value: '28800' });
  });

  test('refuses a session longer than a MicroVM can live', () => {
    expect(() =>
      buildStack(new cdk.App(), {
        session: { maxIdleMinutes: 10, suspendedHours: 7, maxDurationHours: 9 },
      })
    ).toThrow('maxDurationHours');
  });
});

describe('listManifests', () => {
  test('takes the root manifest, the lock file and each workspace package.json only', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rtr-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
    for (const ws of ['b-ws', 'a-ws']) {
      fs.mkdirSync(path.join(root, 'workspaces', ws, 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'workspaces', ws, 'package.json'), '{}');
      fs.writeFileSync(path.join(root, 'workspaces', ws, 'src', 'package.json'), '{}');
    }
    fs.mkdirSync(path.join(root, 'workspaces', 'no-manifest'));

    expect(listManifests(root)).toEqual([
      'package.json',
      'package-lock.json',
      path.join('workspaces', 'a-ws', 'package.json'),
      path.join('workspaces', 'b-ws', 'package.json'),
    ]);
  });

  test('covers every workspace of this repository', () => {
    const infra = path.join(__dirname, '..', '..', '..', '..');
    const manifests = listManifests(infra);
    expect(manifests).toContain(path.join('workspaces', 'lambda-microvms-remote-test-runner', 'package.json'));
    expect(manifests.length).toBeGreaterThan(50);
  });
});
