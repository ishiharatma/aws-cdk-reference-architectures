import * as cdk from 'aws-cdk-lib';
import { formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { RepositoryStack } from 'lib/stacks/repository-stack';
import { PipelineStack } from 'lib/stacks/pipeline-stack';
import { testEnvParams, testSharedParams } from 'test/parameters/test-params';

describe('CDK Nag AwsSolutions Pack', () => {
  let app: cdk.App;
  let repositoryStack: RepositoryStack;
  let pipelineStack: PipelineStack;

  beforeAll(() => {
    app = new cdk.App();
    const env = { account: '111111111111', region: 'ap-northeast-1' };

    repositoryStack = new RepositoryStack(app, 'NagRepository', {
      env,
      project: 'testproject',
      sharedParams: testSharedParams,
      envParams: testEnvParams,
    });

    pipelineStack = new PipelineStack(app, 'NagPipeline', {
      env,
      isAutoDeleteObject: true,
      project: 'testproject',
      environment: Environment.DEVELOPMENT,
      sharedParams: testSharedParams,
      envParams: testEnvParams,
      repository: repositoryStack.repository,
    });
  });

  test.each([
    ['RepositoryStack', () => repositoryStack],
    ['PipelineStack', () => pipelineStack],
  ])('%s: no unsuppressed warnings', (_name, getStack) => {
    const warnings = nagFindings(getStack()).filter((f) => f.severity === 'warning');
    expect(formatNagFindings(warnings)).toBe('');
  });

  test.each([
    ['RepositoryStack', () => repositoryStack],
    ['PipelineStack', () => pipelineStack],
  ])('%s: no unsuppressed errors', (_name, getStack) => {
    const errors = nagFindings(getStack()).filter((f) => f.severity === 'error');
    expect(formatNagFindings(errors)).toBe('');
  });
});
