/* eslint-disable @typescript-eslint/no-explicit-any */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Environment } from '@common/parameters/environments';
import { BaseStack } from 'lib/stacks/base-stack';
import { Ec2SingleStack } from 'lib/stacks/ec2-single-stack';
import { Ec2AutoRecoveryStack } from 'lib/stacks/ec2-auto-recovery-stack';
import { Ec2AsgSingleStack } from 'lib/stacks/ec2-asg-single-stack';
import { Ec2AsgMultiStack } from 'lib/stacks/ec2-asg-multi-stack';
import { Ec2AsgMultiWarmStack } from 'lib/stacks/ec2-asg-multi-warm-stack';
import { params } from 'parameters/environments';
import '../parameters';

const defaultEnv = { account: '123456789012', region: 'ap-northeast-1' };
const projectName = 'TestProject';
const envName: Environment = Environment.TEST;

const envParamsOrUndefined = params[envName];
if (!envParamsOrUndefined) throw new Error(`No parameters found for environment: ${envName}`);
const envParams = envParamsOrUndefined;

/** Builds every pattern stack in one app for the snapshot tests. */
function buildStacks() {
  const app = new cdk.App();
  cdk.Tags.of(app).add('Project', projectName);
  cdk.Tags.of(app).add('Environment', envName);

  const base = new BaseStack(app, 'Base', {
    project: projectName,
    environment: envName,
    env: defaultEnv,
    isAutoDeleteObject: true,
    config: envParams.vpcConfig,
  });

  const single = new Ec2SingleStack(app, 'Ec2Single', {
    project: projectName,
    environment: envName,
    env: defaultEnv,
    vpc: base.vpc,
    ec2Config: envParams.ec2Config,
  });

  const autoRecovery = new Ec2AutoRecoveryStack(app, 'Ec2AutoRecovery', {
    project: projectName,
    environment: envName,
    env: defaultEnv,
    vpc: base.vpc,
    ec2Config: envParams.ec2Config,
  });

  const asgSingle = new Ec2AsgSingleStack(app, 'Ec2AsgSingle', {
    project: projectName,
    environment: envName,
    env: defaultEnv,
    vpc: base.vpc,
    ec2Config: envParams.ec2Config,
    ports: envParams.ports,
    allowedIpsforAlb: ['203.0.113.0/24'],
  });

  const asgMulti = new Ec2AsgMultiStack(app, 'Ec2AsgMulti', {
    project: projectName,
    environment: envName,
    env: defaultEnv,
    vpc: base.vpc,
    ec2Config: envParams.ec2Config,
    ports: envParams.ports,
    allowedIpsforAlb: ['203.0.113.0/24'],
  });

  const asgMultiWarm = new Ec2AsgMultiWarmStack(app, 'Ec2AsgMultiWarm', {
    project: projectName,
    environment: envName,
    env: defaultEnv,
    vpc: base.vpc,
    ec2Config: envParams.ec2Config,
    ports: envParams.ports,
    allowedIpsforAlb: ['203.0.113.0/24'],
  });

  return { base, single, autoRecovery, asgSingle, asgMulti, asgMultiWarm };
}

describe('Stack Snapshot Tests', () => {
  const stacks = buildStacks();

  /** Counts the resources in a template by CloudFormation type. */
  function resourceCounts(template: Template): Record<string, number> {
    const json = template.toJSON();
    const counts: Record<string, number> = {};
    Object.values(json.Resources || {}).forEach((r: any) => {
      counts[r.Type] = (counts[r.Type] || 0) + 1;
    });
    return counts;
  }

  describe('Ec2SingleStack', () => {
    const t = Template.fromStack(stacks.single);
    test('full template snapshot', () => expect(t.toJSON()).toMatchSnapshot());
    test('resource counts', () => expect(resourceCounts(t)).toMatchSnapshot());
  });

  describe('Ec2AutoRecoveryStack', () => {
    const t = Template.fromStack(stacks.autoRecovery);
    test('full template snapshot', () => expect(t.toJSON()).toMatchSnapshot());
    test('resource counts', () => expect(resourceCounts(t)).toMatchSnapshot());
  });

  describe('Ec2AsgSingleStack', () => {
    const t = Template.fromStack(stacks.asgSingle);
    test('full template snapshot', () => expect(t.toJSON()).toMatchSnapshot());
    test('resource counts', () => expect(resourceCounts(t)).toMatchSnapshot());
  });

  describe('Ec2AsgMultiStack', () => {
    const t = Template.fromStack(stacks.asgMulti);
    test('full template snapshot', () => expect(t.toJSON()).toMatchSnapshot());
    test('resource counts', () => expect(resourceCounts(t)).toMatchSnapshot());
  });

  describe('Ec2AsgMultiWarmStack', () => {
    const t = Template.fromStack(stacks.asgMultiWarm);
    test('full template snapshot', () => expect(t.toJSON()).toMatchSnapshot());
    test('resource counts', () => expect(resourceCounts(t)).toMatchSnapshot());
  });
});
