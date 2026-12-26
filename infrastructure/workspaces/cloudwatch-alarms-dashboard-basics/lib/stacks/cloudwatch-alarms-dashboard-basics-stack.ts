import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import { MissingDataPolicy } from 'lib/types';

/** Props for {@link CloudWatchBasicsStack}. */
export interface CloudWatchBasicsStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/** Name of the custom metric the function publishes with Embedded Metric Format. */
export const CUSTOM_METRIC_NAME = 'OrdersProcessed';
/** Name of the custom metric produced by the log metric filter. */
export const ERROR_LOG_METRIC_NAME = 'ErrorLogLines';

/**
 * The sample function. It writes one JSON object per line to stdout:
 * - an Embedded Metric Format (EMF) document: CloudWatch Logs turns it into the custom metric `OrdersProcessed`
 *   with no PutMetricData call and no extra IAM permission;
 * - an application log line with a `level` field, which the metric filter and the Logs Insights query use.
 * It fails on purpose in SAMPLE_ERROR_PERCENT % of the invocations so that the alarms have something to show.
 */
const HANDLER_CODE = `
import json
import os
import random
import time

NAMESPACE = os.environ["METRIC_NAMESPACE"]
ERROR_PERCENT = int(os.environ["SAMPLE_ERROR_PERCENT"])


def log(level, message, **fields):
    print(json.dumps({"level": level, "message": message, **fields}))


def handler(event, context):
    order_id = context.aws_request_id
    time.sleep(random.uniform(0.05, 0.3))
    if random.randint(1, 100) <= ERROR_PERCENT:
        log("ERROR", "order failed", orderId=order_id)
        raise RuntimeError("Sample failure")
    orders = random.randint(1, 5)
    # Embedded Metric Format: the "_aws" key tells CloudWatch Logs to extract the metric
    print(json.dumps({
        "_aws": {
            "Timestamp": int(time.time() * 1000),
            "CloudWatchMetrics": [{
                "Namespace": NAMESPACE,
                "Dimensions": [["Service"]],
                "Metrics": [{"Name": "${CUSTOM_METRIC_NAME}", "Unit": "Count"}],
            }],
        },
        "Service": "orders",
        "${CUSTOM_METRIC_NAME}": orders,
        "orderId": order_id,
    }))
    log("INFO", "orders processed", orderId=order_id, orders=orders)
    return {"orders": orders}
`;

const MISSING_DATA: Record<MissingDataPolicy, cloudwatch.TreatMissingData> = {
    breaching: cloudwatch.TreatMissingData.BREACHING,
    notBreaching: cloudwatch.TreatMissingData.NOT_BREACHING,
    ignore: cloudwatch.TreatMissingData.IGNORE,
    missing: cloudwatch.TreatMissingData.MISSING,
};

/**
 * CloudWatch basics on a small sample: a scheduled Python function that emits an EMF custom metric and JSON logs,
 * five kinds of alarms with ALARM and OK actions to an encrypted SNS topic, a saved Logs Insights query and a dashboard.
 */
export class CloudWatchBasicsStack extends cdk.Stack {
    /** The sample function */
    public readonly function: lambda.IFunction;
    /** The function's log group */
    public readonly logGroup: logs.ILogGroup;
    /** Topic that receives ALARM and OK notifications */
    public readonly alarmTopic: sns.ITopic;
    /** Every alarm of the pattern */
    public readonly alarms: cloudwatch.IAlarm[];

    /** Creates the sample function, the alarms, the query and the dashboard. */
    constructor(scope: Construct, id: string, props: CloudWatchBasicsStackProps) {
        super(scope, id, props);
        const p = props.params.cloudWatchBasics;
        const a = p.alarms;
        const prefix = `${props.project}-${props.environment}`;
        const functionName = `${prefix}-cw-sample`;

        const retentionDays = p.logRetentionDays as logs.RetentionDays;
        if (!Object.values(logs.RetentionDays).includes(retentionDays)) {
            throw new Error(`logRetentionDays ${p.logRetentionDays} is not a retention CloudWatch Logs accepts`);
        }
        if (a.window.datapointsToAlarm < 1 || a.window.datapointsToAlarm > a.window.evaluationPeriods) {
            throw new Error(`datapointsToAlarm (${a.window.datapointsToAlarm}) must be between 1 and evaluationPeriods (${a.window.evaluationPeriods})`);
        }
        if (p.sampleErrorPercent < 0 || p.sampleErrorPercent > 100) {
            throw new Error(`sampleErrorPercent must be 0-100, got ${p.sampleErrorPercent}`);
        }

        // ---------------------------------------------------------------- sample workload
        const logGroup = new logs.LogGroup(this, 'LogGroup', {
            logGroupName: `/aws/lambda/${functionName}`,
            retention: retentionDays,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const role = new iam.Role(this, 'ExecutionRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: `Execution role of ${functionName}`,
        });
        // EMF needs nothing more than writing logs: the metric is extracted by CloudWatch Logs
        logGroup.grants.write(role);

        const fn = new lambda.Function(this, 'Function', {
            functionName,
            description: 'CloudWatch basics sample function (EMF custom metric + JSON log lines)',
            runtime: lambda.Runtime.PYTHON_3_15,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromInline(HANDLER_CODE),
            memorySize: 128,
            timeout: cdk.Duration.seconds(10),
            role,
            logGroup,
            // The schedule invokes asynchronously; no Lambda retries keeps one invocation per minute in the metrics
            retryAttempts: 0,
            environment: {
                METRIC_NAMESPACE: p.metricNamespace,
                SAMPLE_ERROR_PERCENT: String(p.sampleErrorPercent),
            },
        });

        // Invoke the function every minute so that the metrics, the anomaly detection model and the
        // "no data" alarm have data without anyone calling it.
        new events.Rule(this, 'SampleTrafficRule', {
            ruleName: `${prefix}-cw-sample-traffic`,
            description: 'Generates sample traffic for the CloudWatch basics pattern',
            schedule: events.Schedule.rate(cdk.Duration.minutes(1)),
            targets: [new targets.LambdaFunction(fn, { retryAttempts: 0 })],
        });

        // ---------------------------------------------------------------- notifications
        // A customer managed key: CloudWatch alarms cannot publish to a topic encrypted with the AWS managed
        // key alias/aws/sns, because that key's policy cannot be changed to allow cloudwatch.amazonaws.com.
        const topicKey = new kms.Key(this, 'AlarmTopicKey', {
            alias: `alias/${prefix}-cw-basics-alarms`,
            description: 'Encrypts the CloudWatch basics alarm topic',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
            pendingWindow: cdk.Duration.days(7),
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
        const topic = new sns.Topic(this, 'AlarmTopic', {
            topicName: `${prefix}-cw-basics-alarms`,
            masterKey: topicKey,
            enforceSSL: true,
        });
        // enforceSSL creates a topic policy, which replaces the default one; CloudWatch needs its own statement.
        topic.addToResourcePolicy(
            new iam.PolicyStatement({
                sid: 'AllowCloudWatchAlarmsPublish',
                principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
                actions: ['sns:Publish'],
                resources: [topic.topicArn],
                conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
            }),
        );
        if (a.notificationEmail) {
            topic.addSubscription(new subscriptions.EmailSubscription(a.notificationEmail));
        }
        const action = new cwActions.SnsAction(topic);

        // ---------------------------------------------------------------- alarms
        const period = cdk.Duration.minutes(a.window.periodMinutes);
        const window = {
            evaluationPeriods: a.window.evaluationPeriods,
            datapointsToAlarm: a.window.datapointsToAlarm,
        };
        const errors = fn.metricErrors({ period, statistic: cloudwatch.Stats.SUM });
        const invocations = fn.metricInvocations({ period, statistic: cloudwatch.Stats.SUM });
        const duration = fn.metricDuration({ period, statistic: cloudwatch.Stats.AVERAGE });
        const ordersProcessed = new cloudwatch.Metric({
            namespace: p.metricNamespace,
            metricName: CUSTOM_METRIC_NAME,
            dimensionsMap: { Service: 'orders' },
            statistic: cloudwatch.Stats.SUM,
            period,
        });

        // 1. Static threshold on a built-in metric. No invocations means no errors: missing data is not breaching.
        const errorsAlarm = new cloudwatch.Alarm(this, 'ErrorsAlarm', {
            alarmName: `${functionName}-errors`,
            alarmDescription: `${functionName}: Errors >= ${a.errorsThreshold} in ${window.datapointsToAlarm} of ${window.evaluationPeriods} periods of ${a.window.periodMinutes} min.`,
            metric: errors,
            threshold: a.errorsThreshold,
            ...window,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: MISSING_DATA.notBreaching,
        });

        // 2. Metric math: error rate in %. IF() avoids dividing by zero when there are no invocations.
        const errorRate = new cloudwatch.MathExpression({
            expression: 'IF(invocations > 0, 100 * errors / invocations, 0)',
            usingMetrics: { errors, invocations },
            label: 'Error rate (%)',
            period,
        });
        const errorRateAlarm = new cloudwatch.Alarm(this, 'ErrorRateAlarm', {
            alarmName: `${functionName}-error-rate`,
            alarmDescription: `${functionName}: error rate >= ${a.errorRatePercentThreshold} %.`,
            metric: errorRate,
            threshold: a.errorRatePercentThreshold,
            ...window,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: MISSING_DATA.notBreaching,
        });

        // 3. Anomaly detection: no fixed threshold, CloudWatch learns the expected band from up to two weeks of
        //    history. Only "slower than usual" alarms. When the function is idle, keep the current state (ignore).
        const durationAnomalyAlarm = new cloudwatch.AnomalyDetectionAlarm(this, 'DurationAnomalyAlarm', {
            alarmName: `${functionName}-duration-anomaly`,
            alarmDescription: `${functionName}: average Duration above the expected band (${a.durationAnomalyBandWidth} standard deviations).`,
            metric: duration,
            stdDevs: a.durationAnomalyBandWidth,
            ...window,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_UPPER_THRESHOLD,
            treatMissingData: MISSING_DATA.ignore,
        });

        // 4. Metric filter: count ERROR log lines. defaultValue 0 publishes 0 for log events that do not match,
        //    so the metric has data whenever the function logs at all.
        const errorLogFilter = logGroup.addMetricFilter('ErrorLogLinesFilter', {
            filterName: `${functionName}-error-log-lines`,
            filterPattern: logs.FilterPattern.stringValue('$.level', '=', 'ERROR'),
            metricNamespace: p.metricNamespace,
            metricName: ERROR_LOG_METRIC_NAME,
            metricValue: '1',
            defaultValue: 0,
            unit: cloudwatch.Unit.COUNT,
        });
        const errorLogAlarm = new cloudwatch.Alarm(this, 'ErrorLogLinesAlarm', {
            alarmName: `${functionName}-error-log-lines`,
            alarmDescription: `${functionName}: ERROR log lines >= ${a.errorLogLinesThreshold}.`,
            metric: errorLogFilter.metric({ period, statistic: cloudwatch.Stats.SUM }),
            threshold: a.errorLogLinesThreshold,
            ...window,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: MISSING_DATA.notBreaching,
        });

        // 5. Heartbeat on the custom metric: here "no data" is the problem (the job stopped), so missing data breaches.
        const noOrdersAlarm = new cloudwatch.Alarm(this, 'NoOrdersAlarm', {
            alarmName: `${functionName}-no-orders`,
            alarmDescription: `${functionName}: no ${CUSTOM_METRIC_NAME} reported (the sample traffic or the function stopped).`,
            metric: ordersProcessed,
            threshold: 1,
            ...window,
            comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
            treatMissingData: MISSING_DATA.breaching,
        });

        const alarms = [errorsAlarm, errorRateAlarm, durationAnomalyAlarm, errorLogAlarm, noOrdersAlarm];
        for (const alarm of alarms) {
            alarm.addAlarmAction(action);
            alarm.addOkAction(action);
        }

        // ---------------------------------------------------------------- Logs Insights query
        const errorQuery = new logs.QueryString({
            fields: ['@timestamp', 'level', 'message', 'orderId'],
            filterStatements: ['level = "ERROR"'],
            sort: '@timestamp desc',
            limit: 50,
        });
        new logs.QueryDefinition(this, 'ErrorLogQuery', {
            queryDefinitionName: `${prefix}/cw-basics/recent-errors`,
            queryString: errorQuery,
            logGroups: [logGroup],
        });

        // ---------------------------------------------------------------- dashboard
        const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
            dashboardName: `${prefix}-cw-basics`,
            defaultInterval: cdk.Duration.hours(3),
        });
        dashboard.addWidgets(
            new cloudwatch.TextWidget({
                markdown: `# ${functionName}\nSample function of the CloudWatch basics pattern. Alarms notify the topic \`${prefix}-cw-basics-alarms\` on ALARM and OK.`,
                width: 24,
                height: 2,
            }),
        );
        dashboard.addWidgets(
            new cloudwatch.AlarmStatusWidget({
                title: 'Alarm status',
                alarms,
                width: 24,
                height: 3,
            }),
        );
        dashboard.addWidgets(
            new cloudwatch.GraphWidget({
                title: 'Invocations, errors and error rate',
                left: [invocations, errors],
                right: [errorRate],
                rightAnnotations: [{ value: a.errorRatePercentThreshold, label: 'Error rate threshold' }],
                width: 12,
            }),
            new cloudwatch.GraphWidget({
                title: 'Duration (average) and expected band',
                left: [duration, cloudwatch.Metric.anomalyDetectionFor({ metric: duration, stdDevs: a.durationAnomalyBandWidth, label: 'Expected band' })],
                width: 12,
            }),
        );
        dashboard.addWidgets(
            new cloudwatch.SingleValueWidget({
                title: `${CUSTOM_METRIC_NAME} (EMF custom metric)`,
                metrics: [ordersProcessed],
                setPeriodToTimeRange: true,
                width: 6,
            }),
            new cloudwatch.SingleValueWidget({
                title: `${ERROR_LOG_METRIC_NAME} (metric filter)`,
                metrics: [errorLogFilter.metric({ statistic: cloudwatch.Stats.SUM })],
                setPeriodToTimeRange: true,
                width: 6,
            }),
            new cloudwatch.LogQueryWidget({
                title: 'Recent ERROR log lines (Logs Insights)',
                logGroupNames: [logGroup.logGroupName],
                queryString: errorQuery.toString(),
                view: cloudwatch.LogQueryVisualizationType.TABLE,
                width: 12,
            }),
        );

        this.function = fn;
        this.logGroup = logGroup;
        this.alarmTopic = topic;
        this.alarms = alarms;

        new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
        new cdk.CfnOutput(this, 'AlarmTopicArn', { value: topic.topicArn });
        new cdk.CfnOutput(this, 'DashboardName', { value: dashboard.dashboardName });
    }
}
