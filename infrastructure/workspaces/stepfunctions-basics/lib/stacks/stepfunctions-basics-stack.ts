import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { RetryParams } from 'lib/types';

/** Props for {@link StepFunctionsBasicsStack}. */
export interface StepFunctionsBasicsStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/**
 * Errors raised by the Lambda service itself (throttling, service errors). They are safe to retry
 * because the function code did not run, or ran and can run again (the validation is idempotent).
 */
export const LAMBDA_TRANSIENT_ERRORS = [
    'Lambda.ClientExecutionTimeoutException',
    'Lambda.ServiceException',
    'Lambda.AWSLambdaException',
    'Lambda.SdkClientException',
    'Lambda.TooManyRequestsException',
];

/** Error type raised by the validation function for a temporary failure (Python exception class name). */
export const TRANSIENT_VALIDATION_ERROR = 'TransientValidationError';

/**
 * Validation function. It returns `valid: false` for business errors (handled by the Choice state)
 * and raises an exception only for technical, retryable errors.
 */
const VALIDATE_ORDER_CODE = `
import json
import logging

logger = logging.getLogger()
logger.setLevel(logging.INFO)


class TransientValidationError(Exception):
    """A temporary failure: Step Functions retries it with backoff and jitter."""


def handler(event, context):
    order = event.get("order") or {}
    logger.info(json.dumps({"message": "validate order", "orderId": order.get("orderId")}))

    # Test hook: lets you see the Retry / Catch behaviour without breaking anything.
    if order.get("simulateTransientError"):
        raise TransientValidationError("simulated temporary failure")

    items = order.get("items") or []
    if not order.get("orderId") or not order.get("customerId"):
        return {"valid": False, "reason": "orderId and customerId are required"}
    if not items:
        return {"valid": False, "reason": "an order needs at least one item"}
    for item in items:
        if not item.get("sku") or int(item.get("quantity", 0)) <= 0 or float(item.get("unitPrice", -1)) < 0:
            return {"valid": False, "reason": "every item needs sku, quantity > 0 and unitPrice >= 0"}

    total = round(sum(int(i["quantity"]) * float(i["unitPrice"]) for i in items), 2)
    return {"valid": True, "total": total, "itemCount": len(items)}
`;

/**
 * Step Functions Standard workflow basics: an order flow that shows the main state types,
 * service integrations and error handling, with logging, tracing and an alarm.
 */
export class StepFunctionsBasicsStack extends cdk.Stack {
    /** The order-flow state machine */
    public readonly stateMachine: sfn.IStateMachine;
    /** Orders table written directly by Step Functions (no Lambda) */
    public readonly table: dynamodb.ITable;
    /** Notification topic (failed executions and the alarm) */
    public readonly topic: sns.ITopic;

    /** Creates the table, the validation function, the topic, the state machine and its alarm. */
    constructor(scope: Construct, id: string, props: StepFunctionsBasicsStackProps) {
        super(scope, id, props);
        const p = props.params.orderFlow;
        const prefix = `${props.project}-${props.environment}`;

        // ------------------------------------------------------------------ Data
        // One table, two item types: ORDER#<id>/META (order header) and ORDER#<id>/LINE#<sku> (order lines).
        this.table = new dynamodb.Table(this, 'OrdersTable', {
            tableName: `${prefix}-order-flow-orders`,
            partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
            sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
            billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
            encryption: dynamodb.TableEncryption.AWS_MANAGED,
            pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        // ------------------------------------------------------------ Notification
        // CloudWatch alarms can publish to an encrypted topic only with a customer managed key whose
        // policy allows cloudwatch.amazonaws.com (the AWS managed key for SNS cannot be shared with it).
        const topicKey = new kms.Key(this, 'NotificationTopicKey', {
            alias: `alias/${prefix}-order-flow-notifications`,
            description: 'Encrypts the order-flow notification topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        topicKey.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsToUseTheKey',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
                resources: ['*'],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        this.topic = new sns.Topic(this, 'NotificationTopic', {
            topicName: `${prefix}-order-flow-notifications`,
            displayName: `${prefix} order flow`,
            masterKey: topicKey,
            enforceSSL: true,
        });
        // `enforceSSL` creates a topic policy, which replaces the default policy that let this account's
        // alarms publish. Without this statement the alarm action fails with "not authorized".
        this.topic.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsPublish',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['sns:Publish'],
                resources: [this.topic.topicArn],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        if (p.notificationEmail) {
            this.topic.addSubscription(new subscriptions.EmailSubscription(p.notificationEmail));
        }

        // -------------------------------------------------------------- Function
        const validateLogGroup = new logs.LogGroup(this, 'ValidateOrderLogGroup', {
            logGroupName: `/aws/lambda/${prefix}-validate-order`,
            retention: p.logging.retentionDays as logs.RetentionDays,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const validateFn = new lambda.Function(this, 'ValidateOrderFunction', {
            functionName: `${prefix}-validate-order`,
            description: 'Validates an order and computes its total (called by the order-flow state machine)',
            runtime: lambda.Runtime.PYTHON_3_15,
            handler: 'index.handler',
            code: lambda.Code.fromInline(VALIDATE_ORDER_CODE),
            timeout: cdk.Duration.seconds(10),
            memorySize: 128,
            logGroup: validateLogGroup,
            loggingFormat: lambda.LoggingFormat.JSON,
            tracing: p.tracingEnabled ? lambda.Tracing.ACTIVE : lambda.Tracing.DISABLED,
        });

        // --------------------------------------------------------- State machine
        const definition = this.buildDefinition(validateFn, p.lambdaRetry, p.dynamoRetry, p.confirmationWaitSeconds, p.mapMaxConcurrency);

        const stateMachineLogGroup = new logs.LogGroup(this, 'StateMachineLogGroup', {
            // The /aws/vendedlogs/ prefix avoids the CloudWatch Logs resource policy size limit
            // that many state machines logging to /aws/states/... can hit.
            logGroupName: `/aws/vendedlogs/states/${prefix}-order-flow`,
            retention: p.logging.retentionDays as logs.RetentionDays,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        this.stateMachine = new sfn.StateMachine(this, 'OrderFlowStateMachine', {
            stateMachineName: `${prefix}-order-flow`,
            stateMachineType: sfn.StateMachineType.STANDARD,
            queryLanguage: sfn.QueryLanguage.JSONATA,
            definitionBody: sfn.DefinitionBody.fromChainable(definition),
            timeout: cdk.Duration.minutes(p.executionTimeoutMinutes),
            tracingEnabled: p.tracingEnabled,
            logs: {
                destination: stateMachineLogGroup,
                level: sfn.LogLevel[p.logging.level],
                includeExecutionData: p.logging.includeExecutionData,
            },
            comment: 'Order flow: validate, branch, persist in parallel, wait, succeed; failures are notified by SNS',
        });
        // SnsPublish grants sns:Publish only; the topic is encrypted with a customer managed key.
        topicKey.grant(this.stateMachine, 'kms:Decrypt', 'kms:GenerateDataKey*');

        // ----------------------------------------------------------------- Alarm
        const failedAlarm = new cloudwatch.Alarm(this, 'ExecutionsFailedAlarm', {
            alarmName: `${prefix}-order-flow-executions-failed`,
            alarmDescription: 'At least one order-flow execution failed, timed out or was aborted in the last 5 minutes.',
            metric: new cloudwatch.MathExpression({
                expression: 'failed + timedout + aborted',
                usingMetrics: {
                    failed: this.stateMachine.metricFailed({ statistic: 'Sum' }),
                    timedout: this.stateMachine.metricTimedOut({ statistic: 'Sum' }),
                    aborted: this.stateMachine.metricAborted({ statistic: 'Sum' }),
                },
                label: 'Failed + TimedOut + Aborted executions',
                period: cdk.Duration.minutes(5),
            }),
            threshold: 1,
            evaluationPeriods: 1,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
        failedAlarm.addAlarmAction(new cwActions.SnsAction(this.topic));
        failedAlarm.addOkAction(new cwActions.SnsAction(this.topic));

        new cdk.CfnOutput(this, 'StateMachineArn', { value: this.stateMachine.stateMachineArn });
        new cdk.CfnOutput(this, 'OrdersTableName', { value: this.table.tableName });
        new cdk.CfnOutput(this, 'NotificationTopicArn', { value: this.topic.topicArn });
    }

    /**
     * Builds the workflow:
     *
     * ReceiveOrder (Pass, assigns variables) → ValidateOrder (Lambda) → IsOrderValid (Choice)
     *   ├─ valid → PersistOrder (Parallel: SaveOrderHeader [DynamoDB PutItem] | SaveOrderLines [Map → SDK putItem])
     *   │            → WaitForConfirmation (Wait) → OrderAccepted (Succeed)
     *   └─ otherwise → OrderRejected (Fail)
     * Any technical error left after the retries → NotifyFailure (SNS) → OrderFailed (Fail)
     */
    private buildDefinition(
        validateFn: lambda.IFunction,
        lambdaRetry: RetryParams,
        dynamoRetry: RetryParams,
        waitSeconds: number,
        mapMaxConcurrency: number,
    ): sfn.IChainable {
        // Failure path ---------------------------------------------------------
        const notifyFailure = tasks.SnsPublish.jsonata(this, 'NotifyFailure', {
            topic: this.topic,
            subject: 'Order flow failed',
            message: sfn.TaskInput.fromText(
                '{% $string({"orderId": $orderId, "executionArn": $states.context.Execution.Id, "error": $states.input.Error, "cause": $states.input.Cause}) %}',
            ),
            // Keep the error as the state output so that the Fail state and the execution history show it.
            outputs: '{% $states.input %}',
        });
        const orderFailed = sfn.Fail.jsonata(this, 'OrderFailed', {
            error: 'OrderFlowFailed',
            cause: 'A step failed after its retries; the failure was published to the notification topic.',
        });
        const failureChain = notifyFailure.next(orderFailed);
        const catchProps: sfn.CatchProps = {
            errors: [sfn.Errors.ALL],
            // $states.errorOutput holds {Error, Cause}; the failure path receives only that.
            outputs: '{% $states.errorOutput %}',
        };

        // 1. Receive: keep the order id in a workflow variable so that every later state can read it.
        const receiveOrder = sfn.Pass.jsonata(this, 'ReceiveOrder', {
            assign: { orderId: '{% $states.input.orderId %}' },
        });

        // 2. Validate with Lambda (request-response integration).
        const validateOrder = tasks.LambdaInvoke.jsonata(this, 'ValidateOrder', {
            lambdaFunction: validateFn,
            payload: sfn.TaskInput.fromObject({ order: '{% $states.input %}' }),
            // We declare the Lambda service retries ourselves (below) instead of the CDK default.
            retryOnServiceExceptions: false,
            outputs: { order: '{% $states.input %}', validation: '{% $states.result.Payload %}' },
        });
        validateOrder.addRetry(toRetry(LAMBDA_TRANSIENT_ERRORS, lambdaRetry));
        validateOrder.addRetry(toRetry([TRANSIENT_VALIDATION_ERROR], lambdaRetry));
        validateOrder.addCatch(failureChain, catchProps);

        // 3a. Header: optimized DynamoDB integration (no Lambda, no SDK call written by hand).
        const saveOrderHeader = tasks.DynamoPutItem.jsonata(this, 'SaveOrderHeader', {
            table: this.table,
            item: {
                pk: tasks.DynamoAttributeValue.fromString('{% "ORDER#" & $orderId %}'),
                sk: tasks.DynamoAttributeValue.fromString('META'),
                customerId: tasks.DynamoAttributeValue.fromString('{% $states.input.order.customerId %}'),
                total: tasks.DynamoAttributeValue.numberFromString('{% $string($states.input.validation.total) %}'),
                itemCount: tasks.DynamoAttributeValue.numberFromString('{% $string($states.input.validation.itemCount) %}'),
                status: tasks.DynamoAttributeValue.fromString('ACCEPTED'),
                acceptedAt: tasks.DynamoAttributeValue.fromString('{% $states.context.Execution.StartTime %}'),
                executionId: tasks.DynamoAttributeValue.fromString('{% $states.context.Execution.Id %}'),
            },
            outputs: { saved: 'META' },
        });
        // PutItem with a fixed key is idempotent, so retrying every task error is safe here.
        saveOrderHeader.addRetry(toRetry([sfn.Errors.TASKS_FAILED], dynamoRetry));

        // 3b. Lines: Map over the items, each written with the AWS SDK integration (any API, here putItem).
        const putOrderLine = tasks.CallAwsService.jsonata(this, 'PutOrderLine', {
            service: 'dynamodb',
            action: 'putItem',
            iamResources: [this.table.tableArn],
            parameters: {
                TableName: this.table.tableName,
                Item: {
                    pk: { S: '{% "ORDER#" & $states.input.orderId %}' },
                    sk: { S: '{% "LINE#" & $states.input.line.sku %}' },
                    quantity: { N: '{% $string($states.input.line.quantity) %}' },
                    unitPrice: { N: '{% $string($states.input.line.unitPrice) %}' },
                    lineNo: { N: '{% $string($states.input.index + 1) %}' },
                },
            },
            outputs: '{% $states.input.line.sku %}',
        });
        putOrderLine.addRetry(toRetry([sfn.Errors.TASKS_FAILED], dynamoRetry));
        const saveOrderLines = sfn.Map.jsonata(this, 'SaveOrderLines', {
            items: sfn.ProvideItems.jsonata('{% $states.input.order.items %}'),
            itemSelector: {
                orderId: '{% $orderId %}',
                line: '{% $states.context.Map.Item.Value %}',
                index: '{% $states.context.Map.Item.Index %}',
            },
            maxConcurrency: mapMaxConcurrency,
            outputs: { savedLines: '{% $states.result %}' },
        });
        saveOrderLines.itemProcessor(putOrderLine);

        // 3. Persist header and lines in parallel; the branch outputs come back as an array.
        const persistOrder = sfn.Parallel.jsonata(this, 'PersistOrder', {
            outputs: {
                orderId: '{% $orderId %}',
                total: '{% $states.input.validation.total %}',
                persisted: '{% $states.result %}',
            },
        });
        persistOrder.branch(saveOrderHeader, saveOrderLines);
        persistOrder.addCatch(failureChain, catchProps);

        // 4. Wait (e.g. a cooling-off period before confirmation). A Standard workflow is billed by
        //    state transition, not by duration, so waiting costs nothing.
        const waitForConfirmation = sfn.Wait.jsonata(this, 'WaitForConfirmation', {
            time: sfn.WaitTime.duration(cdk.Duration.seconds(waitSeconds)),
        });
        const orderAccepted = sfn.Succeed.jsonata(this, 'OrderAccepted', {
            outputs: { orderId: '{% $orderId %}', status: 'ACCEPTED', total: '{% $states.input.total %}' },
        });

        // Business rejection is not a technical error: no retry, no notification, a dedicated Fail state.
        const orderRejected = sfn.Fail.jsonata(this, 'OrderRejected', {
            error: 'OrderRejected',
            cause: 'The order did not pass validation; see the ValidateOrder output for the reason.',
        });

        const isOrderValid = sfn.Choice.jsonata(this, 'IsOrderValid')
            .when(sfn.Condition.jsonata('{% $states.input.validation.valid = true %}'), persistOrder.next(waitForConfirmation).next(orderAccepted))
            .otherwise(orderRejected);

        return receiveOrder.next(validateOrder).next(isOrderValid);
    }
}

/** Retry with exponential backoff, a cap and full jitter (spreads retries of concurrent executions). */
function toRetry(errors: string[], r: RetryParams): sfn.RetryProps {
    return {
        errors,
        maxAttempts: r.maxAttempts,
        interval: cdk.Duration.seconds(r.intervalSeconds),
        backoffRate: r.backoffRate,
        maxDelay: cdk.Duration.seconds(r.maxDelaySeconds),
        jitterStrategy: sfn.JitterType.FULL,
    };
}
