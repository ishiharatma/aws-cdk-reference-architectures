import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';
import { DynamoDbBasicsParams, TableBillingParams, TableEncryptionMode } from 'lib/types';

/** Props for {@link OrdersTableConstruct}. */
export interface OrdersTableConstructProps {
    /** `<project>-<env>` prefix for resource names */
    readonly prefix: string;
    readonly params: DynamoDbBasicsParams;
}

/**
 * Single-table design for customers and their orders.
 *
 * | Access pattern                    | Key condition                                   |
 * | --------------------------------- | ----------------------------------------------- |
 * | Orders of one customer, newest 1st | `PK = CUSTOMER#<id> AND begins_with(SK, ORDER#)` |
 * | Orders in one status, newest 1st   | GSI1: `GSI1PK = STATUS#<status>`                |
 */
export class OrdersTableConstruct extends Construct {
    /** Name of the GSI that serves "orders by status" */
    public static readonly GSI_NAME = 'GSI1';
    public readonly table: dynamodb.ITableV2;
    /** Set only when the encryption mode is `customerManaged` */
    public readonly key?: kms.IKey;

    /** Creates the table (and its key when it is customer managed). */
    constructor(scope: Construct, id: string, props: OrdersTableConstructProps) {
        super(scope, id);
        const p = props.params;
        const removalPolicy = p.retainOnDelete ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;

        if (p.encryption === 'customerManaged') {
            this.key = new kms.Key(this, 'TableKey', {
                alias: `alias/${props.prefix}-orders-table`,
                description: 'Encrypts the orders DynamoDB table',
                enableKeyRotation: true,
                removalPolicy,
            });
        }
        const contributorInsightsSpecification = p.contributorInsights ? { enabled: true } : undefined;

        this.table = new dynamodb.TableV2(this, 'Table', {
            tableName: `${props.prefix}-orders`,
            // Generic key names let one table hold several entity types (single-table design)
            partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
            sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
            billing: toBilling(p.billing),
            encryption: toEncryption(p.encryption, this.key),
            pointInTimeRecoverySpecification: {
                pointInTimeRecoveryEnabled: p.pointInTimeRecovery,
                recoveryPeriodInDays: p.pointInTimeRecovery ? p.recoveryPeriodInDays : undefined,
            },
            deletionProtection: p.deletionProtection,
            removalPolicy,
            timeToLiveAttribute: p.ttlAttributeName,
            contributorInsightsSpecification,
            globalSecondaryIndexes: [
                {
                    indexName: OrdersTableConstruct.GSI_NAME,
                    partitionKey: { name: 'GSI1PK', type: dynamodb.AttributeType.STRING },
                    sortKey: { name: 'GSI1SK', type: dynamodb.AttributeType.STRING },
                    // Only what the "orders by status" list shows: smaller index, cheaper writes and storage
                    projectionType: dynamodb.ProjectionType.INCLUDE,
                    nonKeyAttributes: ['customerId', 'orderId', 'total', p.ttlAttributeName],
                },
            ],
        });
    }
}

/** Billing mode from the parameters. */
function toBilling(billing: TableBillingParams): dynamodb.Billing {
    if (billing.mode === 'onDemand') {
        return dynamodb.Billing.onDemand({
            maxReadRequestUnits: billing.maxReadRequestUnits,
            maxWriteRequestUnits: billing.maxWriteRequestUnits,
        });
    }
    return dynamodb.Billing.provisioned({
        readCapacity: dynamodb.Capacity.fixed(billing.readCapacity),
        writeCapacity: dynamodb.Capacity.autoscaled({
            minCapacity: billing.minWriteCapacity,
            maxCapacity: billing.maxWriteCapacity,
            targetUtilizationPercent: billing.targetWriteUtilizationPercent,
        }),
    });
}

/** Table encryption from the parameters. */
function toEncryption(mode: TableEncryptionMode, key?: kms.IKey): dynamodb.TableEncryptionV2 {
    switch (mode) {
        case 'awsOwned':
            return dynamodb.TableEncryptionV2.dynamoOwnedKey();
        case 'awsManaged':
            return dynamodb.TableEncryptionV2.awsManagedKey();
        case 'customerManaged':
            if (!key) {
                throw new Error('customerManaged encryption needs a key');
            }
            return dynamodb.TableEncryptionV2.customerManagedKey(key);
    }
}
