/**
 * How the table is billed.
 * - `onDemand`: pay per request, no capacity planning (the default for new and spiky workloads)
 * - `provisioned`: pay per hour for read/write capacity units, auto scaled between min and max
 */
export type TableBillingParams =
    | {
          readonly mode: 'onDemand';
          /** Optional cap on read request units per second (protects against runaway cost) */
          readonly maxReadRequestUnits?: number;
          /** Optional cap on write request units per second */
          readonly maxWriteRequestUnits?: number;
      }
    | {
          readonly mode: 'provisioned';
          /** Fixed read capacity units */
          readonly readCapacity: number;
          /** Minimum write capacity units for auto scaling */
          readonly minWriteCapacity: number;
          /** Maximum write capacity units for auto scaling */
          readonly maxWriteCapacity: number;
          /** Target utilization (%) for write auto scaling */
          readonly targetWriteUtilizationPercent: number;
      };

/**
 * Server-side encryption of the table. Every DynamoDB table is encrypted at rest; this only chooses the key.
 * - `awsOwned`: a key owned by DynamoDB, free, not visible in your account (no CloudTrail entries for key use)
 * - `awsManaged`: the `aws/dynamodb` KMS key in your account, KMS request charges apply, usage shows in CloudTrail
 * - `customerManaged`: a KMS key this stack creates; you control its key policy, rotation and deletion
 */
export type TableEncryptionMode = 'awsOwned' | 'awsManaged' | 'customerManaged';

/**
 * How the sample Lambda function is granted access to the table.
 * - `readWriteData`: `table.grantReadWriteData()` (every data-plane read and write action, on the table and all indexes)
 * - `fineGrained`: only `PutItem` on the table and `Query` on the table and the GSI
 */
export type TableAccessGrantMode = 'readWriteData' | 'fineGrained';

/**
 * Parameters for the DynamoDB basics pattern.
 */
export interface DynamoDbBasicsParams {
    readonly billing: TableBillingParams;
    readonly encryption: TableEncryptionMode;
    /** Point-in-time recovery (continuous backups) */
    readonly pointInTimeRecovery: boolean;
    /** Days of continuous backups kept by point-in-time recovery (1-35) */
    readonly recoveryPeriodInDays: number;
    /** DynamoDB deletion protection: the table cannot be deleted (also not by CloudFormation) while this is on */
    readonly deletionProtection: boolean;
    /** Keep the table (and its key) when the stack is deleted */
    readonly retainOnDelete: boolean;
    /** CloudWatch Contributor Insights for the table and the GSI (most accessed / throttled keys; extra charge) */
    readonly contributorInsights: boolean;
    /** Name of the TTL attribute (epoch seconds). Items past this time are deleted by DynamoDB in the background */
    readonly ttlAttributeName: string;
    /** Days until an order item expires (written by the sample function into the TTL attribute) */
    readonly orderTtlDays: number;
    readonly grantMode: TableAccessGrantMode;
    /** Retention of the sample function's log group (days) */
    readonly logRetentionDays: number;
}
