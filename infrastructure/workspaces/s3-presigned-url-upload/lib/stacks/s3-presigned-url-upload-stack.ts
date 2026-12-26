import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';

/** Props for {@link PresignedUploadStack}. */
export interface PresignedUploadStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/** Key prefixes used in the upload bucket. */
export const UPLOAD_PREFIX = 'uploads/';
export const ACCEPTED_PREFIX = 'accepted/';

/**
 * Direct browser uploads to S3 with presigned POST.
 *
 * 1. `POST /uploads` on an HTTP API calls the issuer function, which returns a presigned POST for
 *    `uploads/<uuid>` with content-type and content-length-range conditions.
 * 2. The browser POSTs the file straight to the private bucket (no bytes pass through Lambda).
 * 3. S3 sends "Object Created" to EventBridge; a rule invokes the validator, which moves accepted
 *    files to `accepted/` and tags rejected ones for the lifecycle rule to delete.
 */
export class PresignedUploadStack extends cdk.Stack {
    /** The private upload bucket */
    public readonly bucket: s3.IBucket;
    /** The HTTP API that issues presigned POSTs */
    public readonly api: apigwv2.IHttpApi;
    /** Issues presigned POSTs */
    public readonly issueFunction: lambda.IFunction;
    /** Validates uploaded objects */
    public readonly validateFunction: lambda.IFunction;

    /** Creates the stack. */
    constructor(scope: Construct, id: string, props: PresignedUploadStackProps) {
        super(scope, id, props);
        const p = props.params.presignedUpload;
        const prefix = `${props.project}-${props.environment}`;
        const retention = p.logRetentionDays as logs.RetentionDays;

        // ------------------------------------------------------------------ bucket
        const bucket = new s3.Bucket(this, 'UploadBucket', {
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
            encryption: s3.BucketEncryption.S3_MANAGED,
            enforceSSL: true,
            minimumTLSVersion: 1.2,
            cors: [
                {
                    allowedOrigins: [p.allowedOrigin],
                    allowedMethods: [s3.HttpMethods.POST],
                    allowedHeaders: ['*'],
                    exposedHeaders: ['ETag', 'Location'],
                    maxAge: 3000,
                },
            ],
            lifecycleRules: [
                {
                    id: 'abort-incomplete-multipart-uploads',
                    abortIncompleteMultipartUploadAfter: cdk.Duration.days(p.abortIncompleteMultipartUploadDays),
                },
                {
                    id: 'expire-unprocessed-uploads',
                    prefix: UPLOAD_PREFIX,
                    expiration: cdk.Duration.days(p.unprocessedExpirationDays),
                },
            ],
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        // S3 -> EventBridge. `eventBridgeEnabled: true` on the L2 Bucket is implemented with the
        // Custom::S3BucketNotifications resource (an extra Lambda + role with a managed policy).
        // The CloudFormation property does the same natively, so set it on the L1 instead.
        const cfnBucket = bucket.node.defaultChild as s3.CfnBucket;
        cfnBucket.notificationConfiguration = {
            eventBridgeConfiguration: { eventBridgeEnabled: true },
        };
        this.bucket = bucket;

        const commonEnv = {
            BUCKET_NAME: bucket.bucketName,
            MAX_UPLOAD_BYTES: String(p.maxUploadBytes),
            ALLOWED_CONTENT_TYPES: p.allowedContentTypes.join(','),
        };

        // ------------------------------------------------------------------ issuer
        const issueFunctionName = `${prefix}-issue-upload`;
        const issueLogGroup = new logs.LogGroup(this, 'IssueLogGroup', {
            logGroupName: `/aws/lambda/${issueFunctionName}`,
            retention,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const issueRole = new iam.Role(this, 'IssueRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Signs presigned POSTs for uploads/*; a presigned request carries only what this role may do',
        });
        issueLogGroup.grants.write(issueRole);
        // The presigned POST is signed with this role's credentials: S3 authorises the upload as this
        // role, so the role must be able to put objects - and only under uploads/.
        issueRole.addToPrincipalPolicy(new iam.PolicyStatement({
            actions: ['s3:PutObject'],
            resources: [bucket.arnForObjects(`${UPLOAD_PREFIX}*`)],
        }));
        const issueFunction = new lambda.Function(this, 'IssueFunction', {
            functionName: issueFunctionName,
            runtime: lambda.Runtime.PYTHON_3_15,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromAsset(path.join(__dirname, '../../lambda/issue-upload')),
            memorySize: 256,
            timeout: cdk.Duration.seconds(5),
            role: issueRole,
            logGroup: issueLogGroup,
            loggingFormat: lambda.LoggingFormat.JSON,
            environment: {
                ...commonEnv,
                PRESIGN_EXPIRY_SECONDS: String(p.presignExpirySeconds),
            },
        });
        this.issueFunction = issueFunction;

        // ------------------------------------------------------------------ HTTP API
        const api = new apigwv2.HttpApi(this, 'UploadApi', {
            apiName: `${prefix}-upload-api`,
            description: 'Issues presigned POSTs for direct browser uploads to S3',
            createDefaultStage: false,
            corsPreflight: {
                allowOrigins: [p.allowedOrigin],
                allowMethods: [apigwv2.CorsHttpMethod.POST],
                allowHeaders: ['content-type', 'authorization'],
                maxAge: cdk.Duration.hours(1),
            },
        });
        const accessLogGroup = new logs.LogGroup(this, 'ApiAccessLogGroup', {
            logGroupName: `/aws/apigateway/${prefix}-upload-api`,
            retention,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        new apigwv2.HttpStage(this, 'DefaultStage', {
            httpApi: api,
            stageName: '$default',
            autoDeploy: true,
            throttle: { rateLimit: p.apiRateLimit, burstLimit: p.apiBurstLimit },
            accessLogSettings: {
                destination: new apigwv2.LogGroupLogDestination(accessLogGroup),
                format: apigw.AccessLogFormat.custom(JSON.stringify({
                    requestId: '$context.requestId',
                    ip: '$context.identity.sourceIp',
                    requestTime: '$context.requestTime',
                    routeKey: '$context.routeKey',
                    status: '$context.status',
                    responseLength: '$context.responseLength',
                    integrationError: '$context.integrationErrorMessage',
                })),
            },
        });
        api.addRoutes({
            path: '/uploads',
            methods: [apigwv2.HttpMethod.POST],
            integration: new integrations.HttpLambdaIntegration('IssueIntegration', issueFunction),
        });
        this.api = api;

        // ------------------------------------------------------------------ validator
        const validateFunctionName = `${prefix}-validate-upload`;
        const validateLogGroup = new logs.LogGroup(this, 'ValidateLogGroup', {
            logGroupName: `/aws/lambda/${validateFunctionName}`,
            retention,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const validateRole = new iam.Role(this, 'ValidateRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Reads and removes uploads/*, writes accepted/*',
        });
        validateLogGroup.grants.write(validateRole);
        validateRole.addToPrincipalPolicy(new iam.PolicyStatement({
            sid: 'ReadAndRemoveUploads',
            actions: ['s3:GetObject', 's3:GetObjectTagging', 's3:PutObjectTagging', 's3:DeleteObject'],
            resources: [bucket.arnForObjects(`${UPLOAD_PREFIX}*`)],
        }));
        validateRole.addToPrincipalPolicy(new iam.PolicyStatement({
            sid: 'WriteAccepted',
            // CopyObject with MetadataDirective COPY needs PutObject (+ PutObjectTagging when tags are copied)
            actions: ['s3:PutObject', 's3:PutObjectTagging'],
            resources: [bucket.arnForObjects(`${ACCEPTED_PREFIX}*`)],
        }));
        const validateFunction = new lambda.Function(this, 'ValidateFunction', {
            functionName: validateFunctionName,
            runtime: lambda.Runtime.PYTHON_3_15,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromAsset(path.join(__dirname, '../../lambda/validate-upload')),
            memorySize: 256,
            timeout: cdk.Duration.seconds(30),
            role: validateRole,
            logGroup: validateLogGroup,
            loggingFormat: lambda.LoggingFormat.JSON,
            environment: commonEnv,
        });
        this.validateFunction = validateFunction;

        // ------------------------------------------------------------------ EventBridge rule
        const ruleDlq = new sqs.Queue(this, 'ValidateRuleDlq', {
            queueName: `${prefix}-validate-upload-dlq`,
            encryption: sqs.QueueEncryption.SQS_MANAGED,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(14),
        });
        new events.Rule(this, 'UploadCreatedRule', {
            ruleName: `${prefix}-upload-created`,
            description: 'New objects under uploads/ in the upload bucket',
            eventPattern: {
                source: ['aws.s3'],
                detailType: ['Object Created'],
                detail: {
                    bucket: { name: [bucket.bucketName] },
                    object: { key: [{ prefix: UPLOAD_PREFIX }] },
                },
            },
            targets: [
                new targets.LambdaFunction(validateFunction, {
                    retryAttempts: 4,
                    maxEventAge: cdk.Duration.hours(2),
                    deadLetterQueue: ruleDlq,
                }),
            ],
        });

        // ------------------------------------------------------------------ outputs
        new cdk.CfnOutput(this, 'ApiEndpoint', { value: `${api.apiEndpoint}/uploads` });
        new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
        new cdk.CfnOutput(this, 'RuleDlqUrl', { value: ruleDlq.queueUrl });
    }
}
