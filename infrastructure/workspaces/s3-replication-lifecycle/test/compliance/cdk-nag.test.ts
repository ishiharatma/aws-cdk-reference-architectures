import * as cdk from 'aws-cdk-lib';
import { NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { buildStacks, testParams } from 'test/helpers';

/**
 * CDK Nag (AwsSolutions) on both stacks, with Object Lock off (default) and on.
 */
describe.each([
    ['default', testParams()],
    ['object-lock', testParams((p) => ({ ...p, replicaObjectLock: { mode: 'GOVERNANCE', retentionDays: 30 } }))],
])('CDK Nag AwsSolutions Pack (%s)', (_name, envParams) => {
    const app = new cdk.App();
    const { source, destination } = buildStacks(envParams, app);
    applySuppressions(source, destination);

    describe.each([
        ['Source', source],
        ['Destination', destination],
    ])('%s stack', (_stackName, stack) => {
        const findings = nagFindings(stack);

        test('no unsuppressed Warnings', () => {
            expect(formatNagFindings(findings.filter((f) => f.severity === 'warning'))).toBe('');
        });

        test('no unsuppressed Errors', () => {
            expect(formatNagFindings(findings.filter((f) => f.severity === 'error'))).toBe('');
        });
    });
});

/** Suppressions with a concrete reason for each finding. */
function applySuppressions(source: cdk.Stack, destination: cdk.Stack): void {
    for (const [stack, bucket] of [
        [source, 'SourceBucket'],
        [destination, 'DestinationBucket'],
    ] as const) {
        NagSuppressions.addResourceSuppressionsByPath(stack, `${stack.node.path}/${bucket}/Resource`, [
            {
                id: 'AwsSolutions-S1',
                reason: 'Server access logging is out of scope for this replication sample; use CloudTrail S3 data events or a central access-log bucket in a real workload.',
            },
        ]);
    }
    NagSuppressions.addResourceSuppressionsByPath(source, `${source.node.path}/ReplicationRole/DefaultPolicy/Resource`, [
        {
            id: 'AwsSolutions-IAM5',
            reason: 'Replication acts on every object version of the source and destination buckets (bucket ARN/*). The replica key is matched as key/* in the DR region, narrowed by the kms:ResourceAliases, kms:ViaService and encryption-context conditions, because an alias ARN in Resource never matches KMS calls.',
        },
    ]);
}
