import * as cdk from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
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
    cdk.Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    describe.each([
        ['Source', source],
        ['Destination', destination],
    ])('%s stack', (_stackName, stack) => {
        test('no unsuppressed Warnings', () => {
            const warnings = Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('AwsSolutions-.*'));
            warnings.forEach((w) => console.log(w.id, JSON.stringify(w.entry.data)));
            expect(warnings).toHaveLength(0);
        });

        test('no unsuppressed Errors', () => {
            const errors = Annotations.fromStack(stack).findError('*', Match.stringLikeRegexp('AwsSolutions-.*'));
            errors.forEach((e) => console.log(e.id, JSON.stringify(e.entry.data)));
            expect(errors).toHaveLength(0);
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
