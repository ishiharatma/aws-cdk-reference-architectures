import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { KmsSecretsParameterBasicsStack } from 'lib/stacks/kms-secrets-parameter-basics-stack';
import { KmsSecretsParameterParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(
    override: (p: KmsSecretsParameterParams) => KmsSecretsParameterParams = (p) => p,
): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, kmsSecretsParameter: override(base.kmsSecretsParameter) };
}

/** Variant with every optional feature on: extension layer and an imported SecureString parameter. */
export const allFeaturesParams = (): EnvParams =>
    testParams((p) => ({
        ...p,
        useParamsAndSecretsExtension: true,
        existingSecureStringParameterName: '/example/test/app/api-token',
    }));

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): KmsSecretsParameterBasicsStack {
    return new KmsSecretsParameterBasicsStack(app, `${projectName}-test-kms-secrets-parameter-basics`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}
