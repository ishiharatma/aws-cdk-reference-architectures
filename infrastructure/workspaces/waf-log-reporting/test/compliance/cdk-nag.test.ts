import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { WafLogReportingSampleWafStack } from 'lib/stacks/waf-log-reporting-sample-waf-stack';
import { WafLogReportingCwLogsReportStack } from 'lib/stacks/waf-log-reporting-cwlogs-report-stack';
import { WafLogReportingAthenaReportStack } from 'lib/stacks/waf-log-reporting-athena-report-stack';
import { params } from 'parameters/environments';
import '../parameters';

const defaultEnv = {
    account: '123456789012',
    region: 'ap-northeast-1',
};

const projectName = 'WafLogReportingTest';
const envName: Environment = Environment.TEST;

if (!params[envName]) {
    throw new Error(`No parameters found for environment: ${envName}`);
}
const envParams = params[envName];
const SAMPLE_LOG_GROUP_NAME = `aws-waf-logs-${projectName}-${envName}`;

/**
 * Registers tests asserting that the stack returned by `getStack` has no unsuppressed cdk-nag warnings or errors.
 */
function assertNoUnsuppressedFindings(getStack: () => cdk.Stack) {
    let findings: NagFinding[];

    beforeAll(() => {
        // Run the pack on the stack built (with its acknowledgments) by getStack.
        findings = nagFindings(getStack());
    });

    test('No unsuppressed Warnings', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
    });

    test('No unsuppressed Errors', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
    });
}

describe('CDK Nag – WafLogReportingSampleWafStack', () => {
    assertNoUnsuppressedFindings(() => {
        const app = new cdk.App();
        const stack = new WafLogReportingSampleWafStack(app, 'SampleWaf', {
            project: projectName,
            environment: envName,
            env: defaultEnv,
            isAutoDeleteObject: true,
            terminationProtection: false,
            params: envParams,
        });
        NagSuppressions.addStackSuppressions(stack, [
            {
                id: 'AwsSolutions-COG4',
                reason: 'Not applicable: this stack does not expose an API Gateway endpoint.',
            },
        ]);
        return stack;
    });
});

describe('CDK Nag – WafLogReportingCwLogsReportStack', () => {
    assertNoUnsuppressedFindings(() => {
        const app = new cdk.App();
        const stack = new WafLogReportingCwLogsReportStack(app, 'CwLogsReport', {
            project: projectName,
            environment: envName,
            env: defaultEnv,
            isAutoDeleteObject: true,
            terminationProtection: false,
            params: envParams,
            sampleLogGroupName: SAMPLE_LOG_GROUP_NAME,
        });
        NagSuppressions.addStackSuppressions(
            stack,
            [
                {
                    id: 'AwsSolutions-IAM4',
                    reason:
                        'The report Lambda uses the AWS-managed AWSLambdaBasicExecutionRole for CloudWatch Logs '
                        + 'write access, the recommended pattern for functions with no other implicit AWS API access.',
                    appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole'],
                },
                {
                    id: 'AwsSolutions-IAM5',
                    reason:
                        'logs:GetQueryResults/StopQuery operate on a queryId returned by StartQuery, not a log '
                        + 'group ARN, so CloudWatch Logs Insights does not support resource-level scoping for '
                        + 'these two actions (StartQuery itself is scoped to the target log group ARN).',
                },
            ],
            true,
        );
        // Surfaced by the cdk-nag v3 migration: the v2 test added the Aspect to an App that did not
        // contain this stack, so no finding was ever reported.
        NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.node.path}/CwLogsReportFunction/Resource`, [
            {
                id: 'AwsSolutions-L1',
                reason:
                    'The report function is pinned to Python 3.14 (lambda.Runtime.PYTHON_3_14) deliberately. '
                    + 'aws-cdk-lib 2.276.0 added PYTHON_3_15, which makes this rule flag 3.14; the runtime is bumped '
                    + 'on purpose after the handler is verified on it, not by a library upgrade.',
            },
        ]);
        return stack;
    });
});

describe('CDK Nag – WafLogReportingAthenaReportStack', () => {
    assertNoUnsuppressedFindings(() => {
        const app = new cdk.App();
        const stack = new WafLogReportingAthenaReportStack(app, 'AthenaReport', {
            project: projectName,
            environment: envName,
            env: defaultEnv,
            isAutoDeleteObject: true,
            terminationProtection: false,
            params: envParams,
            sampleLogGroupName: SAMPLE_LOG_GROUP_NAME,
        });
        NagSuppressions.addStackSuppressions(
            stack,
            [
                {
                    id: 'AwsSolutions-S1',
                    reason: 'These are example S3 buckets for demonstration and do not require server access logging.',
                },
                {
                    id: 'AwsSolutions-IAM4',
                    reason:
                        'The report Lambda uses the AWS-managed AWSLambdaBasicExecutionRole for CloudWatch Logs '
                        + 'write access, the recommended pattern for functions with no other implicit AWS API access.',
                    appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole'],
                },
                {
                    id: 'AwsSolutions-IAM5',
                    reason:
                        'Wildcards are scoped to object-level actions on a single bucket (e.g. `bucket/*`) generated '
                        + 'by the grantRead/grantReadWrite calls for the WAF logs and Athena query-results buckets, '
                        + 'not account-wide wildcards.',
                },
            ],
            true,
        );
        // Surfaced by the cdk-nag v3 migration: the v2 test added the Aspect to an App that did not
        // contain this stack, so no finding was ever reported.
        NagSuppressions.addResourceSuppressionsByPath(stack, `/${stack.node.path}/AthenaReportFunction/Resource`, [
            {
                id: 'AwsSolutions-L1',
                reason:
                    'The report function is pinned to Python 3.14 (lambda.Runtime.PYTHON_3_14) deliberately. '
                    + 'aws-cdk-lib 2.276.0 added PYTHON_3_15, which makes this rule flag 3.14; the runtime is bumped '
                    + 'on purpose after the handler is verified on it, not by a library upgrade.',
            },
        ]);
        return stack;
    });
});
