import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';

/** Props for {@link LambdaBasicsStack}. */
export interface LambdaBasicsStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/** The function code. Inline code keeps the sample to one file; real projects use `Code.fromAsset`. */
const HANDLER_CODE = `
import json
import logging
import os

logger = logging.getLogger()
GREETING = os.environ["GREETING"]


def handler(event, context):
    # Function URL requests carry requestContext.http; direct (sync or async) invocations carry the raw payload
    http = (event.get("requestContext") or {}).get("http")
    if http is None and event.get("fail"):
        # Lets you try the async retries and the on-failure destination on purpose
        raise RuntimeError("Failure requested by the event")
    body = {
        "message": GREETING,
        "version": os.environ["AWS_LAMBDA_FUNCTION_VERSION"],
        "requestId": context.aws_request_id,
    }
    logger.info("handled", extra={"source": "url" if http else "invoke", "path": http.get("path") if http else None})
    if http is None:
        return body
    return {"statusCode": 200, "headers": {"content-type": "application/json"}, "body": json.dumps(body)}
`;

/**
 * The first Lambda function done right: its own log group and role, a published version behind a `live`
 * alias, an IAM-authenticated Function URL, async retries with an on-failure queue, and alarms.
 */
export class LambdaBasicsStack extends cdk.Stack {
    /** The function */
    public readonly function: lambda.IFunction;
    /** The `live` alias that callers use */
    public readonly alias: lambda.IAlias;
    /** The Function URL of the alias */
    public readonly functionUrl: lambda.IFunctionUrl;
    /** Queue that receives async events that failed every attempt */
    public readonly failureQueue: sqs.IQueue;

    /** Creates the function and everything around it. */
    constructor(scope: Construct, id: string, props: LambdaBasicsStackProps) {
        super(scope, id, props);
        const p = props.params.lambdaBasics;
        const prefix = `${props.project}-${props.environment}`;
        const functionName = `${prefix}-hello`;

        const retentionDays = p.logRetentionDays as logs.RetentionDays;
        if (!Object.values(logs.RetentionDays).includes(retentionDays)) {
            throw new Error(`logRetentionDays ${p.logRetentionDays} is not a retention CloudWatch Logs accepts`);
        }

        // 1. Our own log group: retention and deletion are managed by the stack, not left to Lambda,
        //    which would otherwise create /aws/lambda/<name> on first invoke with "never expire".
        const logGroup = new logs.LogGroup(this, 'LogGroup', {
            logGroupName: `/aws/lambda/${functionName}`,
            retention: retentionDays,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        // 2. Our own role: may write to this log group only (no AWSLambdaBasicExecutionRole, which allows
        //    creating and writing to any log group in the account).
        const role = new iam.Role(this, 'ExecutionRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: `Execution role of ${functionName}`,
        });
        logGroup.grants.write(role);

        // 3. The function
        const fn = new lambda.Function(this, 'Function', {
            functionName,
            description: 'Lambda basics sample function',
            runtime: lambda.Runtime.PYTHON_3_13,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromInline(HANDLER_CODE),
            memorySize: p.memorySize,
            timeout: cdk.Duration.seconds(p.timeoutSeconds),
            reservedConcurrentExecutions: p.reservedConcurrentExecutions,
            role,
            logGroup,
            loggingFormat: lambda.LoggingFormat.JSON,
            applicationLogLevelV2: lambda.ApplicationLogLevel[p.applicationLogLevel],
            systemLogLevelV2: lambda.SystemLogLevel.WARN,
            environment: {
                GREETING: p.greeting,
            },
        });

        // 4. Failure destination for async invocations that used up every retry or got too old
        const failureQueue = new sqs.Queue(this, 'FailureQueue', {
            queueName: `${functionName}-async-failures`,
            encryption: sqs.QueueEncryption.SQS_MANAGED,
            enforceSSL: true,
            retentionPeriod: cdk.Duration.days(14),
        });

        // 5. `live` alias on a published version. `currentVersion` publishes a new version whenever the code
        //    or configuration changes. The async settings are put on the alias, because an EventInvokeConfig
        //    applies to one qualifier only: a config on $LATEST does nothing for calls to `live`.
        const alias = new lambda.Alias(this, 'LiveAlias', {
            aliasName: 'live',
            version: fn.currentVersion,
            description: 'Alias that callers use; move it to roll forward or back',
            maxEventAge: cdk.Duration.seconds(p.asyncInvoke.maxEventAgeSeconds),
            retryAttempts: p.asyncInvoke.retryAttempts,
            onFailure: new destinations.SqsDestination(failureQueue),
        });

        // 6. Function URL with IAM auth: callers must sign requests with SigV4 and be allowed
        //    lambda:InvokeFunctionUrl. AuthType NONE would make the function callable by anyone on the internet.
        const functionUrl = alias.addFunctionUrl({
            authType: lambda.FunctionUrlAuthType.AWS_IAM,
        });

        // 7. Alarms -> SNS topic
        const topic = new sns.Topic(this, 'AlarmTopic', {
            topicName: `${prefix}-lambda-basics-alarms`,
            enforceSSL: true,
        });
        // `enforceSSL` creates a topic policy, which replaces the default policy that let this account's
        // alarms publish. Without this statement the alarm actions fail.
        topic.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsPublish',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['sns:Publish'],
                resources: [topic.topicArn],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        if (p.alarms.notificationEmail) {
            topic.addSubscription(new subscriptions.EmailSubscription(p.alarms.notificationEmail));
        }
        const action = new cwActions.SnsAction(topic);
        const period = cdk.Duration.minutes(p.alarms.periodMinutes);

        // Function-level metrics (dimension FunctionName) count every version and alias of the function.
        const alarms = [
            new cloudwatch.Alarm(this, 'ErrorsAlarm', {
                alarmName: `${functionName}-errors`,
                alarmDescription: `${functionName} returned errors (unhandled exceptions or timeouts).`,
                metric: fn.metricErrors({ period, statistic: cloudwatch.Stats.SUM }),
                threshold: p.alarms.errorsThreshold,
                evaluationPeriods: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            }),
            new cloudwatch.Alarm(this, 'ThrottlesAlarm', {
                alarmName: `${functionName}-throttles`,
                alarmDescription: `${functionName} was throttled (concurrency limit reached).`,
                metric: fn.metricThrottles({ period, statistic: cloudwatch.Stats.SUM }),
                threshold: p.alarms.throttlesThreshold,
                evaluationPeriods: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            }),
            new cloudwatch.Alarm(this, 'AsyncFailuresAlarm', {
                alarmName: `${functionName}-async-failures`,
                alarmDescription: `Async events of ${functionName} failed every attempt and are waiting in ${failureQueue.queueName}.`,
                metric: failureQueue.metricApproximateNumberOfMessagesVisible({ period, statistic: cloudwatch.Stats.MAXIMUM }),
                threshold: 1,
                evaluationPeriods: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            }),
        ];
        for (const alarm of alarms) {
            alarm.addAlarmAction(action);
            alarm.addOkAction(action);
        }

        this.function = fn;
        this.alias = alias;
        this.functionUrl = functionUrl;
        this.failureQueue = failureQueue;

        new cdk.CfnOutput(this, 'FunctionUrl', { value: functionUrl.url, description: 'Function URL (IAM auth, sign with SigV4)' });
        new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
        new cdk.CfnOutput(this, 'AliasArn', { value: alias.functionArn });
        new cdk.CfnOutput(this, 'FailureQueueUrl', { value: failureQueue.queueUrl });
    }
}
