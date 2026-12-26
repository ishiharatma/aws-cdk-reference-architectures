import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { Ec2SsmSessionManagerStack } from 'lib/stacks/ec2-ssm-session-manager-stack';

/** Props for {@link Ec2SsmSessionManagerStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * EC2 + Session Manager stage: one stack with the closed VPC, the endpoints and the instance.
 */
export class Ec2SsmSessionManagerStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new Ec2SsmSessionManagerStack(this, 'Ec2SsmSessionManager', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-ec2-ssm-session-manager`,
            description: 'EC2 instance in an isolated subnet, managed only through Systems Manager Session Manager',
        });
    }
}
