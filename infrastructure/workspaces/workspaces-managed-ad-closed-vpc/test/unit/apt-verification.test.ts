/* eslint-disable @typescript-eslint/no-explicit-any */
import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  aptMirrorEnabled,
  aptVerificationEnabled,
  buildStage,
  requireAptMirror,
  requireAptVerification,
} from '../helpers/stage';
import { validateAptVerificationParams } from 'lib/constructs/apt-verification';
import { referenceAptMirror, referenceAptVerification } from 'parameters/reference-design';

describe('apt verification: parameter switch', () => {
  test('not created by default or with the mirror alone', () => {
    expect(buildStage().aptVerification).toBeUndefined();
    expect(buildStage({ overrides: aptMirrorEnabled }).aptVerification).toBeUndefined();
    expect(referenceAptVerification.enabled).toBe(false);
  });

  test('requires the apt mirror', () => {
    expect(() =>
      buildStage({
        overrides: {
          aptMirror: { ...referenceAptMirror, enabled: false },
          aptVerification: { ...referenceAptVerification, enabled: true },
        },
      })
    ).toThrow(/requires aptMirror.enabled/);
  });

  test('rejects instance types that cannot run WSL2 or NAT', () => {
    expect(() =>
      validateAptVerificationParams({
        ...referenceAptVerification,
        windowsInstanceType: 'm5.large',
      })
    ).toThrow(/nested virtualization/);
    expect(() =>
      validateAptVerificationParams({ ...referenceAptVerification, natInstanceType: 't4g.nano' })
    ).toThrow(/out of memory/);
    expect(() => validateAptVerificationParams(referenceAptVerification)).not.toThrow();
  });
});

describe('apt verification: enabled (egress on)', () => {
  const stage = buildStage({ overrides: aptVerificationEnabled });
  const t = Template.fromStack(requireAptVerification(stage));

  test('stack name and order (verification before mirror)', () => {
    expect(requireAptVerification(stage).stackName).toBe('test-test-ws-apt-verify');
    expect(requireAptMirror(stage).dependencies).toContain(requireAptVerification(stage));
  });

  test('Windows launch template enables nested virtualization', () => {
    t.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: Match.objectLike({
        InstanceType: 'm8i.large',
        CpuOptions: { NestedVirtualization: 'enabled' },
        MetadataOptions: { HttpTokens: 'required' },
      }),
    });
  });

  test('NAT instance: t4g.micro with source/destination check off', () => {
    t.hasResourceProperties('AWS::EC2::Instance', {
      InstanceType: 't4g.micro',
      SourceDestCheck: false,
    });
  });

  test('private subnet default route points at the NAT instance', () => {
    t.hasResourceProperties('AWS::EC2::Route', {
      DestinationCidrBlock: '0.0.0.0/0',
      InstanceId: Match.anyValue(),
    });
  });

  test('S3 gateway endpoint and SSM interface endpoints', () => {
    t.resourcePropertiesCountIs('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Gateway' }, 1);
    t.resourcePropertiesCountIs('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Interface' }, 3);
  });

  test('three SSM Command documents updated by new version', () => {
    t.resourcePropertiesCountIs(
      'AWS::SSM::Document',
      { DocumentType: 'Command', UpdateMethod: 'NewVersion' },
      3
    );
  });

  test('mirror bucket policy allows both gateway endpoints', () => {
    const mirror = Template.fromStack(requireAptMirror(stage));
    const statements = Object.values(mirror.findResources('AWS::S3::BucketPolicy')).flatMap(
      (p: any) => p.Properties.PolicyDocument.Statement
    );
    const anonymous = statements.filter((s: any) => s.Sid?.startsWith('Anonymous'));
    expect(anonymous).toHaveLength(2);
    for (const s of anonymous) {
      expect(s.Condition.StringEquals['aws:SourceVpce']).toHaveLength(2);
    }
  });
});

describe('apt verification: egress off', () => {
  const stage = buildStage({
    overrides: {
      ...aptVerificationEnabled,
      aptVerification: { ...referenceAptVerification, enabled: true, egressEnabled: false },
    },
  });
  const t = Template.fromStack(requireAptVerification(stage));

  test('no default route through the NAT instance; instances are kept', () => {
    t.resourcePropertiesCountIs('AWS::EC2::Route', { InstanceId: Match.anyValue() }, 0);
    t.resourceCountIs('AWS::EC2::Instance', 3);
  });
});
