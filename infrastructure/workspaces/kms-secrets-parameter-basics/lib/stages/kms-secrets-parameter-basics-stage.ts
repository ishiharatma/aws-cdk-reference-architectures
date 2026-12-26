import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { KmsSecretsParameterBasicsStack } from 'lib/stacks/kms-secrets-parameter-basics-stack';

/** Props for {@link KmsSecretsParameterBasicsStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * KMS + Secrets Manager + Parameter Store basics stage: one stack.
 */
export class KmsSecretsParameterBasicsStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new KmsSecretsParameterBasicsStack(this, 'KmsSecretsParameterBasics', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-kms-secrets-parameter-basics`,
            description: 'Customer managed KMS key, Secrets Manager secret, Parameter Store parameters and a Lambda function that reads them',
        });
    }
}
