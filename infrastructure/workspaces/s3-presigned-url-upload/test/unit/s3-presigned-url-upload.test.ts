import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

describe('PresignedUploadStack', () => {
    const template = Template.fromStack(buildStack());

    describe('upload bucket', () => {
        test('is private, S3-managed encrypted and sends events to EventBridge natively', () => {
            template.hasResourceProperties('AWS::S3::Bucket', {
                PublicAccessBlockConfiguration: {
                    BlockPublicAcls: true,
                    BlockPublicPolicy: true,
                    IgnorePublicAcls: true,
                    RestrictPublicBuckets: true,
                },
                OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
                BucketEncryption: {
                    ServerSideEncryptionConfiguration: [
                        { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
                    ],
                },
                NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } },
            });
        });

        test('uses no bucket-notification custom resource', () => {
            template.resourceCountIs('Custom::S3BucketNotifications', 0);
            template.resourceCountIs('AWS::Lambda::Function', 2);
        });

        test('CORS allows only POST from the configured origin', () => {
            template.hasResourceProperties('AWS::S3::Bucket', {
                CorsConfiguration: {
                    CorsRules: [
                        Match.objectLike({
                            AllowedOrigins: ['https://app.example.com'],
                            AllowedMethods: ['POST'],
                        }),
                    ],
                },
            });
        });

        test('lifecycle aborts incomplete multipart uploads and expires unprocessed uploads', () => {
            template.hasResourceProperties('AWS::S3::Bucket', {
                LifecycleConfiguration: {
                    Rules: [
                        Match.objectLike({ Id: 'abort-incomplete-multipart-uploads', AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 }, Status: 'Enabled' }),
                        Match.objectLike({ Id: 'expire-unprocessed-uploads', Prefix: 'uploads/', ExpirationInDays: 3, Status: 'Enabled' }),
                    ],
                },
            });
        });

        test('bucket policy denies requests without TLS and below TLS 1.2', () => {
            template.hasResourceProperties('AWS::S3::BucketPolicy', {
                PolicyDocument: {
                    Statement: Match.arrayWith([
                        Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
                        Match.objectLike({ Effect: 'Deny', Condition: { NumericLessThan: { 's3:TlsVersion': 1.2 } } }),
                    ]),
                },
            });
        });
    });

    describe('issuer', () => {
        test('the function receives the limits as environment variables', () => {
            template.hasResourceProperties('AWS::Lambda::Function', {
                FunctionName: 'example-test-issue-upload',
                Runtime: 'python3.15',
                Architectures: ['arm64'],
                Environment: {
                    Variables: Match.objectLike({
                        MAX_UPLOAD_BYTES: String(10 * 1024 * 1024),
                        PRESIGN_EXPIRY_SECONDS: '300',
                        ALLOWED_CONTENT_TYPES: 'image/png,image/jpeg,application/pdf',
                    }),
                },
            });
        });

        test('the signing role may only PutObject under uploads/', () => {
            const policies = template.findResources('AWS::IAM::Policy', {
                Properties: { Roles: [{ Ref: Match.stringLikeRegexp('^IssueRole') }] },
            });
            const statements = Object.values(policies).flatMap((p) => p.Properties.PolicyDocument.Statement);
            const s3Statements = statements.filter((s) => JSON.stringify(s.Action).includes('s3:'));
            expect(s3Statements).toHaveLength(1);
            expect(s3Statements[0].Action).toBe('s3:PutObject');
            expect(JSON.stringify(s3Statements[0].Resource)).toContain('/uploads/*');
        });

        test('HTTP API has CORS for the origin and a POST /uploads route', () => {
            template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
                ProtocolType: 'HTTP',
                CorsConfiguration: Match.objectLike({ AllowOrigins: ['https://app.example.com'], AllowMethods: ['POST'] }),
            });
            template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'POST /uploads' });
        });

        test('the $default stage is throttled and writes access logs', () => {
            template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
                StageName: '$default',
                AutoDeploy: true,
                DefaultRouteSettings: { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
                AccessLogSettings: { DestinationArn: Match.anyValue(), Format: Match.stringLikeRegexp('\\$context.requestId') },
            });
        });
    });

    describe('validator', () => {
        test('EventBridge rule matches Object Created under uploads/ of this bucket', () => {
            template.hasResourceProperties('AWS::Events::Rule', {
                EventPattern: {
                    source: ['aws.s3'],
                    'detail-type': ['Object Created'],
                    detail: {
                        bucket: { name: [{ Ref: Match.stringLikeRegexp('^UploadBucket') }] },
                        object: { key: [{ prefix: 'uploads/' }] },
                    },
                },
                Targets: [
                    Match.objectLike({
                        RetryPolicy: { MaximumRetryAttempts: 4, MaximumEventAgeInSeconds: 7200 },
                        DeadLetterConfig: { Arn: Match.anyValue() },
                    }),
                ],
            });
        });

        test('the validator role reads uploads/ and writes accepted/ only', () => {
            const policies = template.findResources('AWS::IAM::Policy', {
                Properties: { Roles: [{ Ref: Match.stringLikeRegexp('^ValidateRole') }] },
            });
            const statements = Object.values(policies).flatMap((p) => p.Properties.PolicyDocument.Statement);
            const read = statements.find((s) => s.Sid === 'ReadAndRemoveUploads');
            const write = statements.find((s) => s.Sid === 'WriteAccepted');
            expect(read.Action).toEqual(['s3:GetObject', 's3:GetObjectTagging', 's3:PutObjectTagging', 's3:DeleteObject']);
            expect(JSON.stringify(read.Resource)).toContain('/uploads/*');
            expect(write.Action).toEqual(['s3:PutObject', 's3:PutObjectTagging']);
            expect(JSON.stringify(write.Resource)).toContain('/accepted/*');
        });

        test('no function role has an AWS managed policy', () => {
            const roles = template.findResources('AWS::IAM::Role');
            Object.values(roles).forEach((r) => expect(r.Properties.ManagedPolicyArns).toBeUndefined());
        });
    });

    test('parameters drive the CORS origin', () => {
        const t = Template.fromStack(buildStack(testParams((p) => ({ ...p, allowedOrigin: 'http://localhost:5173' }))));
        t.hasResourceProperties('AWS::S3::Bucket', {
            CorsConfiguration: { CorsRules: [Match.objectLike({ AllowedOrigins: ['http://localhost:5173'] })] },
        });
        t.hasResourceProperties('AWS::ApiGatewayV2::Api', {
            CorsConfiguration: Match.objectLike({ AllowOrigins: ['http://localhost:5173'] }),
        });
    });
});
