import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';
import { DynamoDbBasicsParams } from 'lib/types';

/** Props for {@link OrdersFunctionConstruct}. */
export interface OrdersFunctionConstructProps {
    /** `<project>-<env>` prefix for resource names */
    readonly prefix: string;
    readonly params: DynamoDbBasicsParams;
    readonly table: dynamodb.ITableV2;
    /** Name of the GSI the function queries */
    readonly gsiName: string;
    /** Customer managed key of the table, if any */
    readonly tableKey?: kms.IKey;
}

/**
 * Small Python function that writes and queries orders, with the least access the selected grant mode allows.
 */
export class OrdersFunctionConstruct extends Construct {
    public readonly function: lambda.IFunction;

    /** Creates the log group, the role and the function, and grants access to the table. */
    constructor(scope: Construct, id: string, props: OrdersFunctionConstructProps) {
        super(scope, id);
        const p = props.params;
        const functionName = `${props.prefix}-orders-api`;

        const logGroup = new logs.LogGroup(this, 'LogGroup', {
            logGroupName: `/aws/lambda/${functionName}`,
            retention: p.logRetentionDays,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        // A role without the AWSLambdaBasicExecutionRole managed policy: logs only to its own log group
        const role = new iam.Role(this, 'Role', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: `Execution role of ${functionName}`,
        });
        logGroup.grants.write(role);

        this.function = new lambda.Function(this, 'Function', {
            functionName,
            description: 'Puts and queries orders in the single-table design sample',
            runtime: lambda.Runtime.PYTHON_3_15,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromInline(
                fs.readFileSync(path.join(__dirname, '../../lambda/orders/index.py'), 'utf8'),
            ),
            memorySize: 256,
            timeout: cdk.Duration.seconds(10),
            role,
            logGroup,
            environment: {
                TABLE_NAME: props.table.tableName,
                GSI_NAME: props.gsiName,
                TTL_ATTRIBUTE: p.ttlAttributeName,
                ORDER_TTL_DAYS: String(p.orderTtlDays),
            },
        });

        if (p.grantMode === 'readWriteData') {
            // Every data-plane action (GetItem, Query, Scan, PutItem, UpdateItem, DeleteItem, Batch*...)
            // on the table and `index/*`, plus the KMS actions when the table has a customer managed key.
            props.table.grantReadWriteData(this.function);
        } else {
            // Only what the code calls: PutItem on the table, Query on the table and on the one GSI.
            role.addToPrincipalPolicy(
                new iam.PolicyStatement({
                    sid: 'PutOrders',
                    actions: ['dynamodb:PutItem'],
                    resources: [props.table.tableArn],
                }),
            );
            role.addToPrincipalPolicy(
                new iam.PolicyStatement({
                    sid: 'QueryOrders',
                    actions: ['dynamodb:Query'],
                    resources: [props.table.tableArn, `${props.table.tableArn}/index/${props.gsiName}`],
                }),
            );
            // Hand-written statements (and `table.grant()`) do not touch the key: grant it explicitly.
            // Same KMS actions `grantReadWriteData()` adds, but only when the call comes through DynamoDB.
            if (props.tableKey) {
                role.addToPrincipalPolicy(
                    new iam.PolicyStatement({
                        sid: 'UseTableKeyThroughDynamoDb',
                        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:DescribeKey'],
                        resources: [props.tableKey.keyArn],
                        conditions: {
                            StringEquals: { 'kms:ViaService': `dynamodb.${cdk.Stack.of(this).region}.amazonaws.com` },
                        },
                    }),
                );
            }
        }
    }
}
