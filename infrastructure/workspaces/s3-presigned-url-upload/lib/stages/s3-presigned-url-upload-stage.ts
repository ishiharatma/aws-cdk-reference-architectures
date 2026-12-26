import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { PresignedUploadStack } from 'lib/stacks/s3-presigned-url-upload-stack';

/** Props for {@link PresignedUploadStage}. */
export interface StageProps extends cdk.StageProps {
    readonly project: string;
    readonly environment: Environment;
    readonly terminationProtection: boolean;
    readonly params: EnvParams;
}

/**
 * Presigned upload stage: one stack with the upload API, the private bucket and the validation function.
 */
export class PresignedUploadStage extends cdk.Stage {
    /** Creates the stage. */
    constructor(scope: Construct, id: string, props: StageProps) {
        super(scope, id, props);
        new PresignedUploadStack(this, 'PresignedUpload', {
            project: props.project,
            environment: props.environment,
            params: props.params,
            env: props.env,
            terminationProtection: props.terminationProtection,
            stackName: `${props.project}-${props.environment}-s3-presigned-url-upload`,
            description: 'Direct browser uploads to a private S3 bucket with presigned POST, validated by an EventBridge-triggered Lambda',
        });
    }
}
