import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

const TABLE = 'AWS::DynamoDB::GlobalTable';

describe('OrdersTableConstruct', () => {
    const template = Template.fromStack(buildStack());

    test('TableV2 synthesizes a single-region AWS::DynamoDB::GlobalTable with the generic PK/SK keys', () => {
        template.resourceCountIs(TABLE, 1);
        template.resourceCountIs('AWS::DynamoDB::Table', 0);
        template.hasResourceProperties(TABLE, {
            TableName: 'example-test-orders',
            KeySchema: [
                { AttributeName: 'PK', KeyType: 'HASH' },
                { AttributeName: 'SK', KeyType: 'RANGE' },
            ],
            Replicas: [Match.objectLike({ Region: 'ap-northeast-1' })],
        });
    });

    test('on-demand billing with a request unit cap (read cap on the replica, write cap on the table)', () => {
        template.hasResourceProperties(TABLE, {
            BillingMode: 'PAY_PER_REQUEST',
            WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 50 },
            Replicas: [Match.objectLike({ ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 100 } })],
        });
    });

    test('GSI1 serves "orders by status" and projects only the listed attributes', () => {
        template.hasResourceProperties(TABLE, {
            GlobalSecondaryIndexes: [
                {
                    IndexName: 'GSI1',
                    KeySchema: [
                        { AttributeName: 'GSI1PK', KeyType: 'HASH' },
                        { AttributeName: 'GSI1SK', KeyType: 'RANGE' },
                    ],
                    Projection: {
                        ProjectionType: 'INCLUDE',
                        NonKeyAttributes: ['customerId', 'orderId', 'total', 'expiresAt'],
                    },
                },
            ],
        });
    });

    test('TTL is enabled on the expiresAt attribute', () => {
        template.hasResourceProperties(TABLE, {
            TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
        });
    });

    test('PITR and deletion protection are rendered on the replica, not on the table', () => {
        template.hasResourceProperties(TABLE, {
            Replicas: [
                Match.objectLike({
                    PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: 7 },
                    DeletionProtectionEnabled: false,
                }),
            ],
        });
        template.hasResource(TABLE, { DeletionPolicy: 'Delete', UpdateReplacePolicy: 'Delete' });
    });

    test('production-like parameters: deletion protection, retain, 35-day PITR', () => {
        const prd = Template.fromStack(
            buildStack(testParams({ deletionProtection: true, retainOnDelete: true, recoveryPeriodInDays: 35 })),
        );
        prd.hasResource(TABLE, {
            DeletionPolicy: 'Retain',
            UpdateReplacePolicy: 'Retain',
            Properties: Match.objectLike({
                Replicas: [
                    Match.objectLike({
                        DeletionProtectionEnabled: true,
                        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: 35 },
                    }),
                ],
            }),
        });
    });

    test('contributor insights on the table also turns it on for the GSI', () => {
        const t = Template.fromStack(buildStack(testParams({ contributorInsights: true })));
        t.hasResourceProperties(TABLE, {
            Replicas: [
                Match.objectLike({
                    ContributorInsightsSpecification: { Enabled: true },
                    GlobalSecondaryIndexes: [{ IndexName: 'GSI1', ContributorInsightsSpecification: { Enabled: true } }],
                }),
            ],
        });
        template.hasResourceProperties(TABLE, {
            Replicas: [Match.objectLike({ ContributorInsightsSpecification: Match.absent() })],
        });
    });

    describe('encryption', () => {
        test('AWS owned key renders SSEEnabled: false (still encrypted at rest) and creates no KMS key', () => {
            template.hasResourceProperties(TABLE, { SSESpecification: { SSEEnabled: false } });
            template.resourceCountIs('AWS::KMS::Key', 0);
        });

        test('AWS managed key renders SSEType KMS without a key ARN', () => {
            const t = Template.fromStack(buildStack(testParams({ encryption: 'awsManaged' })));
            t.hasResourceProperties(TABLE, { SSESpecification: { SSEEnabled: true, SSEType: 'KMS' } });
            t.resourceCountIs('AWS::KMS::Key', 0);
        });

        test('customer managed key: a rotated KMS key referenced from the replica', () => {
            const t = Template.fromStack(buildStack(testParams({ encryption: 'customerManaged' })));
            t.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
            t.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/example-test-orders-table' });
            t.hasResourceProperties(TABLE, {
                SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
                Replicas: [
                    Match.objectLike({
                        SSESpecification: { KMSMasterKeyId: { 'Fn::GetAtt': [Match.stringLikeRegexp('OrdersTableKey'), 'Arn'] } },
                    }),
                ],
            });
        });
    });

    test('provisioned billing: fixed reads, auto scaled writes', () => {
        const t = Template.fromStack(
            buildStack(
                testParams({
                    billing: {
                        mode: 'provisioned',
                        readCapacity: 5,
                        minWriteCapacity: 1,
                        maxWriteCapacity: 10,
                        targetWriteUtilizationPercent: 70,
                    },
                }),
            ),
        );
        t.hasResourceProperties(TABLE, {
            BillingMode: 'PROVISIONED',
            WriteProvisionedThroughputSettings: {
                WriteCapacityAutoScalingSettings: Match.objectLike({
                    MinCapacity: 1,
                    MaxCapacity: 10,
                    TargetTrackingScalingPolicyConfiguration: { TargetValue: 70 },
                }),
            },
            Replicas: [Match.objectLike({ ReadProvisionedThroughputSettings: { ReadCapacityUnits: 5 } })],
        });
    });
});
