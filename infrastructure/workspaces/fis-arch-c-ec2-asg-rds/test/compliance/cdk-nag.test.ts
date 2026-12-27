import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { params } from 'parameters/environments';
import '../parameters';

import { BaseStack } from 'lib/stacks/base-stack';
import { AppStack } from 'lib/stacks/app-stack';
import { FisStack } from 'lib/stacks/fis-stack';

const defaultEnv = {
    account: '123456789012',
    region: 'ap-northeast-1',
};

const projectName = 'fis-chaos-c';
const envName: Environment = Environment.TEST;

const envParamsOrUndefined = params[envName];
if (!envParamsOrUndefined) {
    throw new Error(`No parameters found for environment: ${envName}`);
}
const envParams = envParamsOrUndefined;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Builds the base, app and FIS stacks in a new app; `appId` prefixes the stack ids. */
function makeStacks(appId: string) {
    const app = new cdk.App();

    const baseStack = new BaseStack(app, `${appId}Base`, {
        project: projectName,
        environment: envName,
        env: defaultEnv,
        isAutoDeleteObject: true,
        terminationProtection: false,
        vpcConfig: envParams.vpcConfig,
    });

    const appStack = new AppStack(app, `${appId}App`, {
        project: projectName,
        environment: envName,
        env: defaultEnv,
        isAutoDeleteObject: true,
        terminationProtection: false,
        vpc: baseStack.vpc,
        auroraCluster: baseStack.auroraCluster,
        auroraSecret: baseStack.auroraSecret,
        cloudfrontManagedPrefixList: envParams.cloudfrontManagedPrefixList,
    });

    const fisStack = new FisStack(app, `${appId}Fis`, {
        project: projectName,
        environment: envName,
        env: defaultEnv,
        terminationProtection: false,
        asg: appStack.asg,
        alb: appStack.alb,
        auroraCluster: baseStack.auroraCluster,
        alarmEmail: envParams.alarmEmail,
    });

    return { app, baseStack, appStack, fisStack };
}

// ---------------------------------------------------------------------------
// Suppression helpers
// ---------------------------------------------------------------------------

/** Adds the cdk-nag suppressions for the base stack, each with its reason. */
function suppressBaseStack(stack: BaseStack): void {
    const p = `/${stack.stackName}`;

    // Aurora deletion protection is intentionally disabled — chaos demo cluster
    // that is destroyed with the stack and never holds production data.
    NagSuppressions.addResourceSuppressionsByPath(stack, `${p}/Aurora/Resource`, [
        {
            id: 'AwsSolutions-RDS10',
            reason:
                'Deletion protection is intentionally disabled for this chaos demo cluster. ' +
                'The cluster is destroyed with the stack and never holds production data.',
        },
    ]);

    // AuroraSecret: automatic rotation is out of scope for a short-lived chaos demo.
    // The secret is destroyed with the stack; production deployments should enable rotation.
    NagSuppressions.addResourceSuppressionsByPath(stack, `${p}/AuroraSecret/Resource`, [
        {
            id: 'AwsSolutions-SMG4',
            reason:
                'Automatic secret rotation is not configured. This is a chaos engineering demo ' +
                'where the cluster and secret are destroyed after the experiment window. ' +
                'Rotation is out of scope for this short-lived reference pattern.',
        },
    ]);

    // DbSecurityGroup: AwsSolutions-EC23 cannot be validated because vpc.vpcCidrBlock
    // resolves to an intrinsic function (Fn::GetAtt on VPC CidrBlock) at synthesis time.
    // The ingress source is restricted to the VPC CIDR — not 0.0.0.0/0.
    // cdk-nag v3 reports a rule that throws under the rule's own id (v2: CdkNagValidationFailure).
    NagSuppressions.addResourceSuppressionsByPath(stack, `${p}/DbSecurityGroup/Resource`, [
        {
            id: 'AwsSolutions-EC23',
            reason:
                'AwsSolutions-EC23 cannot be validated: vpc.vpcCidrBlock resolves to an ' +
                'intrinsic function at synthesis time. The actual ingress source is the VPC CIDR ' +
                '(not 0.0.0.0/0); cdk-nag cannot evaluate intrinsic values at synth time.',
        },
    ]);

    // Stack-wide suppressions:
    // VPC7: VPC Flow Logs are out of scope for this chaos engineering demo.
    // RDS6: IAM database authentication is not enabled (Secrets Manager credentials used).
    // IAM4/IAM5: CDK-managed LogRetention Lambda (created by cloudwatchLogsRetention on Aurora)
    //   uses AWSLambdaBasicExecutionRole and requires wildcard log management permissions.
    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-VPC7',
                reason:
                    'VPC Flow Logs are not enabled. Network traffic analysis is out of scope ' +
                    'for this chaos engineering reference pattern.',
            },
            {
                id: 'AwsSolutions-RDS6',
                reason:
                    'IAM database authentication is not enabled. Credentials are managed via ' +
                    'Secrets Manager. IAM auth is out of scope for this chaos engineering reference pattern.',
            },
            {
                id: 'AwsSolutions-IAM4',
                reason:
                    'CDK-managed LogRetention Lambda (for Aurora CloudWatch log retention) ' +
                    'uses AWSLambdaBasicExecutionRole, which is the accepted baseline for internal CDK custom resources.',
                appliesTo: [
                    'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
                ],
            },
            {
                id: 'AwsSolutions-IAM5',
                reason:
                    'CDK-managed LogRetention Lambda service role requires wildcard permissions ' +
                    'for log group management (CreateLogGroup, PutRetentionPolicy). These are ' +
                    'CDK-generated internal resources not under direct author control.',
            },
        ],
        true,
    );
}

/** Adds the cdk-nag suppressions for the app stack, each with its reason. */
function suppressAppStack(stack: AppStack): void {
    const p = `/${stack.stackName}`;

    // CloudFront: default *.cloudfront.net certificate, no WAF, no access logging,
    // no geo restriction — all intentionally absent for a chaos engineering demo.
    NagSuppressions.addResourceSuppressionsByPath(stack, `${p}/Distribution/Resource`, [
        {
            id: 'AwsSolutions-CFR4',
            reason:
                'Distribution uses the default CloudFront certificate (no custom domain). ' +
                'TLSv1 is enforced by CloudFront regardless of minimumProtocolVersion in that case.',
        },
        {
            id: 'AwsSolutions-CFR2',
            reason: 'WAF integration is out of scope for this EC2 chaos reference pattern.',
        },
        {
            id: 'AwsSolutions-CFR3',
            reason:
                'CloudFront access logging is not enabled. Adding a log bucket with ACL mode ' +
                'is out of scope for this reference pattern which focuses on FIS chaos scenarios.',
        },
        {
            id: 'AwsSolutions-CFR1',
            reason:
                'Geo restriction is intentionally absent. This is a public demo for FIS chaos ' +
                'engineering — geographic access restrictions are out of scope.',
        },
    ]);

    // EC2 instance role: AmazonSSMManagedInstanceCore is required for SSM agent
    // registration (needed for FIS C-2 CPU stress and C-4 network blackhole actions).
    // AwsSolutions-IAM5: grantRead on the Aurora secret generates wildcard sub-resource arns.
    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-IAM4',
                reason:
                    'AmazonSSMManagedInstanceCore is required for SSM agent registration on EC2 instances. ' +
                    'The SSM agent is the mechanism FIS uses to inject CPU stress (C-2) and network blackhole (C-4).',
                appliesTo: [
                    'Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore',
                ],
            },
        ],
        true,
    );

    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-IAM5',
                reason:
                    'Wildcard permissions are generated by Secret.grantRead() for sub-resource ARNs. ' +
                    'The secret ARN itself is scoped to the Aurora secret.',
            },
        ],
        true,
    );

    // ASG: no scaling notifications (AwsSolutions-AS3) — out of scope for chaos demo.
    // Cooldown period (AwsSolutions-AS1) uses CDK defaults, which is acceptable here.
    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-AS3',
                reason:
                    'ASG scaling notifications are not configured. ' +
                    'This is a chaos engineering demo — SNS scaling notifications are out of scope.',
            },
        ],
        true,
    );

    // S3 buckets: ALB log bucket and error page bucket have no server access logging.
    // These are internal operational buckets for a chaos demo, not production data stores.
    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-S1',
                reason:
                    'Server access logging is not enabled on the ALB log bucket and error page bucket. ' +
                    'These are internal operational buckets for a chaos engineering demo, not production stores.',
            },
        ],
        true,
    );

    // CDK-managed BucketDeployment Lambda (for error page S3 deployment):
    // - AwsSolutions-L1: Lambda runtime may not be recognised as latest by cdk-nag (CDK-internal resource)
    // - AwsSolutions-IAM4: uses AWSLambdaBasicExecutionRole (accepted baseline for CDK custom resources)
    // - AwsSolutions-IAM5: wildcard on S3 and CloudWatch for BucketDeployment operations
    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-L1',
                reason:
                    'CDK-managed BucketDeployment Lambda uses a CDK-controlled runtime. ' +
                    'The runtime is managed by CDK internals and not under direct author control.',
            },
            {
                id: 'AwsSolutions-IAM4',
                reason:
                    'CDK-managed BucketDeployment Lambda ServiceRole uses AWSLambdaBasicExecutionRole, ' +
                    'which is the accepted baseline for CDK internal custom resource Lambdas.',
                appliesTo: [
                    'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
                ],
            },
        ],
        true,
    );
}

/** Adds the cdk-nag suppressions for the FIS stack, each with its reason. */
function suppressFisStack(stack: FisStack): void {
    // FIS log delivery requires broad CloudWatch Logs management permissions
    // (no resource-level restrictions for log delivery API actions).
    // ec2:DescribeInstances, ssm:GetCommandInvocation, etc. cannot be scoped to a resource.
    // SNS alarm topic: internal operational topic, only publisher is CloudWatch alarm action.
    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-IAM5',
                reason:
                    'FIS experiment logging to CloudWatch requires log delivery management actions ' +
                    '(CreateLogDelivery, ListLogDeliveries, etc.) which do not support resource-level ' +
                    'restrictions. ec2:DescribeInstances and SSM monitoring actions also require wildcard resources.',
            },
            {
                id: 'AwsSolutions-SNS3',
                reason:
                    'The FIS alarm topic is an internal operational topic whose only publisher is ' +
                    'the CloudWatch alarm action. No external publishers exist. ' +
                    'Enforcing SSL via aws:SecureTransport is out of scope for this chaos reference pattern.',
            },
        ],
        true,
    );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CDK Nag AwsSolutions — BaseStack', () => {
    let findings: NagFinding[];

    beforeAll(() => {
        const { baseStack } = makeStacks('NagBase');
        suppressBaseStack(baseStack);
        findings = nagFindings(baseStack);
    });

    test('No unsuppressed Warnings', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
    });

    test('No unsuppressed Errors', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
    });
});

describe('CDK Nag AwsSolutions — AppStack', () => {
    let findings: NagFinding[];

    beforeAll(() => {
        const { appStack } = makeStacks('NagApp');
        suppressAppStack(appStack);
        findings = nagFindings(appStack);
    });

    test('No unsuppressed Warnings', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
    });

    test('No unsuppressed Errors', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
    });
});

describe('CDK Nag AwsSolutions — FisStack', () => {
    let findings: NagFinding[];

    beforeAll(() => {
        const { fisStack } = makeStacks('NagFis');
        suppressFisStack(fisStack);
        findings = nagFindings(fisStack);
    });

    test('No unsuppressed Warnings', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
    });

    test('No unsuppressed Errors', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
    });
});
