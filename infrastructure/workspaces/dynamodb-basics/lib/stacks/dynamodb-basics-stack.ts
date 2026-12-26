import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { OrdersFunctionConstruct } from 'lib/constructs/orders-function-construct';
import { OrdersTableConstruct } from 'lib/constructs/orders-table-construct';

/** Props for {@link DynamoDbBasicsStack}. */
export interface DynamoDbBasicsStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/**
 * DynamoDB basics: a single-table orders table (TableV2) and a small Lambda function that uses it.
 */
export class DynamoDbBasicsStack extends cdk.Stack {
    public readonly orders: OrdersTableConstruct;
    public readonly api: OrdersFunctionConstruct;

    /** Creates the table and the sample function. */
    constructor(scope: Construct, id: string, props: DynamoDbBasicsStackProps) {
        super(scope, id, props);
        const p = props.params.dynamodb;
        const prefix = `${props.project}-${props.environment}`;

        this.orders = new OrdersTableConstruct(this, 'Orders', { prefix, params: p });
        this.api = new OrdersFunctionConstruct(this, 'OrdersApi', {
            prefix,
            params: p,
            table: this.orders.table,
            gsiName: OrdersTableConstruct.GSI_NAME,
            tableKey: this.orders.key,
        });

        new cdk.CfnOutput(this, 'TableName', { value: this.orders.table.tableName });
        new cdk.CfnOutput(this, 'FunctionName', { value: this.api.function.functionName });
    }
}
