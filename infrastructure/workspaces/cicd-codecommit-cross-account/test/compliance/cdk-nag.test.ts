import * as cdk from 'aws-cdk-lib';
import { formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { RepositoryStack } from 'lib/stacks/repository-stack';
import { PipelineStack } from 'lib/stacks/pipeline-stack';
import { getTestEnvParams, testEnvParamsMap, testSharedParams } from 'test/parameters/test-params';

describe('CDK Nag AwsSolutions Pack', () => {
  let app: cdk.App;
  let repositoryStack: RepositoryStack;
  let devPipelineStack: PipelineStack;
  let stgPipelineStack: PipelineStack;

  beforeAll(() => {
    app = new cdk.App();

    repositoryStack = new RepositoryStack(app, 'NagRepository', {
      env: { account: '111111111111', region: 'ap-northeast-1' },
      project: 'testproject',
      sharedParams: testSharedParams,
      envParamsMap: testEnvParamsMap,
    });

    devPipelineStack = new PipelineStack(app, 'NagPipelineDev', {
      env: { account: '111111111111', region: 'ap-northeast-1' },
      isAutoDeleteObject: true,
      project: 'testproject',
      environment: Environment.DEVELOPMENT,
      sharedParams: testSharedParams,
      envParams: getTestEnvParams(Environment.DEVELOPMENT),
    });

    stgPipelineStack = new PipelineStack(app, 'NagPipelineStg', {
      env: { account: '222222222222', region: 'ap-northeast-1' },
      isAutoDeleteObject: true,
      project: 'testproject',
      environment: Environment.STAGING,
      sharedParams: testSharedParams,
      envParams: getTestEnvParams(Environment.STAGING),
    });

  });

  test.each([
    ['RepositoryStack', () => repositoryStack],
    ['PipelineStack (dev)', () => devPipelineStack],
    ['PipelineStack (stg)', () => stgPipelineStack],
  ])('%s: no unsuppressed warnings', (_name, getStack) => {
    const warnings = nagFindings(getStack()).filter((f) => f.severity === 'warning');
    expect(formatNagFindings(warnings)).toBe('');
  });

  test.each([
    ['RepositoryStack', () => repositoryStack],
    ['PipelineStack (dev)', () => devPipelineStack],
    ['PipelineStack (stg)', () => stgPipelineStack],
  ])('%s: no unsuppressed errors', (_name, getStack) => {
    const errors = nagFindings(getStack()).filter((f) => f.severity === 'error');
    expect(formatNagFindings(errors)).toBe('');
  });
});
