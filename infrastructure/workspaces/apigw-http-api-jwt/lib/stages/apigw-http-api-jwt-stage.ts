import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { ApigwHttpApiJwtStack } from 'lib/stacks/apigw-http-api-jwt-stack';

/** Props for {@link ApigwHttpApiJwtStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * HTTP API + JWT authorizer stage: one stack with the user pool, the API and its Lambda integrations.
 */
export class ApigwHttpApiJwtStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new ApigwHttpApiJwtStack(this, 'ApigwHttpApiJwt', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-apigw-http-api-jwt`,
            description: 'API Gateway HTTP API protected by a Cognito JWT authorizer with route-level scopes',
        });
    }
}
