import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { Route53PhzDelegationStack } from 'lib/stacks/route53-phz-delegation-stack';
import { EnvParams } from 'lib/types/route53-phz-delegation-params';
import { params } from 'parameters/environments';
import '../parameters';

const defaultEnv = { account: '123456789012', region: 'us-east-1' };
const projectName = 'TestProject';
const envName: Environment = Environment.TEST;
const loaded = params[envName];
if (!loaded) {
    throw new Error(`No parameters found for environment: ${envName}`);
}
const envParams: EnvParams = loaded;

describe('CDK Nag AwsSolutions Pack', () => {
    let stack: Route53PhzDelegationStack;
    let findings: NagFinding[];

    beforeAll(() => {
        const app = new cdk.App();
        stack = new Route53PhzDelegationStack(app, 'Route53PhzDelegation', {
            project: projectName,
            environment: envName,
            env: defaultEnv,
            isAutoDeleteObject: true,
            terminationProtection: false,
            params: envParams,
        });

        applySuppressions(stack);
        findings = nagFindings(stack);
    });

    test('No unsuppressed Warnings', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
    });

    test('No unsuppressed Errors', () => {
        expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
    });
});

/**
 * Suppressions are scoped to demonstration test/BIND9 instances, the cost-optimised
 * (flow-logs-off) VPCs, and security groups whose CIDR is an intrinsic VPC reference.
 */
function applySuppressions(stack: Route53PhzDelegationStack): void {
    const pathPrefix = `/${stack.stackName}`;

    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-VPC7',
                reason: 'VPC Flow Logs are disabled for cost in this demonstration workspace. Enable in production (enableFlowLogsToCloudWatch).',
            },
        ],
        true,
    );

    // EC2 instances (BIND9 forwarder + Hub test instance).
    for (const instanceId of ['OnPremDnsForwarder', 'HubTestInstance']) {
        NagSuppressions.addResourceSuppressionsByPath(stack, `${pathPrefix}/${instanceId}/SecurityGroup/Resource`, [
            {
                // cdk-nag v3 reports a rule that cannot be evaluated under the rule's own id (v2 used CdkNagValidationFailure).
                id: 'AwsSolutions-EC23',
                reason: 'The security group references a VPC CIDR via an intrinsic function (Fn::GetAtt), which cdk-nag cannot evaluate at synth time.',
            },
        ]);
        NagSuppressions.addResourceSuppressionsByPath(
            stack,
            `${pathPrefix}/${instanceId}/Resource/InstanceRole/Resource`,
            [
                {
                    id: 'AwsSolutions-IAM4',
                    reason: 'Demonstration instances use the AWS managed policy AmazonSSMManagedInstanceCore for Session Manager access. Use a custom managed policy in production.',
                    appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore'],
                },
            ],
        );
        NagSuppressions.addResourceSuppressionsByPath(stack, `${pathPrefix}/${instanceId}/Resource/Resource`, [
            {
                id: 'AwsSolutions-EC28',
                reason: 'Detailed monitoring is unnecessary for short-lived demonstration instances.',
            },
            {
                id: 'AwsSolutions-EC29',
                reason: 'Termination protection is intentionally off so the demonstration stack can be torn down cleanly.',
            },
        ]);
    }

    // Additional security groups whose ingress CIDR is an intrinsic reference to a VPC CIDR.
    for (const path of [
        'OnPremDnsServerSecurityGroup/Resource',
        'HubInboundEndpoint/SecurityGroup/Resource',
        'HubOutboundEndpoint/SecurityGroup/Resource',
        'DevInboundDelegationEndpoint/SecurityGroup/Resource',
        'StgInboundDelegationEndpoint/SecurityGroup/Resource',
        'HubSsmEndpointsSecurityGroup/Resource',
        'OnPremSsmEndpointsSecurityGroup/Resource',
    ]) {
        NagSuppressions.addResourceSuppressionsByPath(stack, `${pathPrefix}/${path}`, [
            {
                // cdk-nag v3 reports a rule that cannot be evaluated under the rule's own id (v2 used CdkNagValidationFailure).
                id: 'AwsSolutions-EC23',
                reason: 'Security group ingress references a VPC CIDR via an intrinsic function (Fn::GetAtt), which cdk-nag cannot evaluate at synth time.',
            },
        ]);
    }
}
