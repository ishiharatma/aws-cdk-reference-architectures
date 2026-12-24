import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

/** Props for {@link ReplicationMonitoringConstruct}. */
export interface ReplicationMonitoringConstructProps {
    readonly prefix: string;
    readonly dbInstanceIdentifier: string;
    readonly dbInstanceArn: string;
    readonly destinationRegion: string;
    readonly checkIntervalMinutes: number;
    readonly unhealthyChecks: number;
    readonly maxLagMinutes: number;
    readonly maxSourceAgeMinutes: number;
    readonly topic: sns.ITopic;
}

/**
 * Scheduled check of the cross-Region replication, published as custom metrics, and the alarms on them.
 *
 * The "healthy" alarm treats a missing check as unhealthy, so a check that stops running (or fails before
 * publishing) is reported like a broken replication instead of going silent.
 */
export class ReplicationMonitoringConstruct extends Construct {
    /** Metric namespace of the check */
    public readonly namespace: string;

    /** Creates the function, its schedule and the alarms. */
    constructor(scope: Construct, id: string, props: ReplicationMonitoringConstructProps) {
        super(scope, id);
        const stack = cdk.Stack.of(this);
        this.namespace = `${props.prefix}/RdsBackupReplication`;

        const logGroup = new logs.LogGroup(this, 'CheckLogGroup', {
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const role = new iam.Role(this, 'CheckRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Reads the RDS backup replication state and publishes it as metrics',
        });
        logGroup.grants.write(role);
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'DescribeSourceInstance',
                actions: ['rds:DescribeDBInstances'],
                resources: [props.dbInstanceArn],
            }),
        );
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'DescribeReplicatedBackups',
                actions: ['rds:DescribeDBInstanceAutomatedBackups'],
                resources: [`arn:${stack.partition}:rds:${props.destinationRegion}:${stack.account}:auto-backup:*`],
            }),
        );
        role.addToPolicy(
            new iam.PolicyStatement({
                sid: 'PublishMetrics',
                actions: ['cloudwatch:PutMetricData'],
                resources: ['*'],
                conditions: { StringEquals: { 'cloudwatch:namespace': this.namespace } },
            }),
        );

        const check = new lambda.Function(this, 'CheckFunction', {
            runtime: lambda.Runtime.PYTHON_3_13,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromAsset(path.join(__dirname, '../../src/lambda/replication-check'), {
                exclude: ['test_*.py', '__pycache__'],
            }),
            timeout: cdk.Duration.seconds(30),
            memorySize: 128,
            role,
            logGroup,
            environment: {
                SOURCE_DB_INSTANCE_ID: props.dbInstanceIdentifier,
                DESTINATION_REGION: props.destinationRegion,
                METRIC_NAMESPACE: this.namespace,
            },
            description: 'Checks the cross-Region replication of the RDS automated backups',
        });

        new events.Rule(this, 'CheckSchedule', {
            description: 'Run the RDS backup replication check',
            schedule: events.Schedule.rate(cdk.Duration.minutes(props.checkIntervalMinutes)),
            targets: [new targets.LambdaFunction(check, { retryAttempts: 2 })],
        });

        const action = new cloudwatchActions.SnsAction(props.topic);
        const period = cdk.Duration.minutes(props.checkIntervalMinutes);
        const metric = (metricName: string, statistic: string): cloudwatch.Metric =>
            new cloudwatch.Metric({
                namespace: this.namespace,
                metricName,
                dimensionsMap: { DBInstanceIdentifier: props.dbInstanceIdentifier },
                period,
                statistic,
            });
        const alarm = (alarmId: string, name: string, description: string, alarmProps: Omit<cloudwatch.AlarmProps, 'alarmName' | 'alarmDescription'>): void => {
            const created = new cloudwatch.Alarm(this, alarmId, {
                ...alarmProps,
                alarmName: `${props.prefix}-rds-backup-replication-${name}`,
                alarmDescription: description,
            });
            created.addAlarmAction(action);
            created.addOkAction(action);
        };

        alarm(
            'UnhealthyAlarm',
            'unhealthy',
            `The automated backups of ${props.dbInstanceIdentifier} are not replicating to ${props.destinationRegion}, or the check stopped publishing. ` +
                'Check the replication on the source instance and the check function logs.',
            {
                metric: metric('ReplicationHealthy', 'Minimum'),
                threshold: 1,
                comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
                evaluationPeriods: props.unhealthyChecks,
                datapointsToAlarm: props.unhealthyChecks,
                treatMissingData: cloudwatch.TreatMissingData.BREACHING,
            },
        );
        alarm(
            'LagAlarm',
            'lag-high',
            `The DR copy in ${props.destinationRegion} is more than ${props.maxLagMinutes} minutes behind the source.`,
            {
                metric: metric('ReplicationLagMinutes', 'Maximum'),
                threshold: props.maxLagMinutes,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                evaluationPeriods: props.unhealthyChecks,
                datapointsToAlarm: props.unhealthyChecks,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            },
        );
        alarm(
            'SourceAgeAlarm',
            'source-stale',
            `The newest restorable time of ${props.dbInstanceIdentifier} is older than ${props.maxSourceAgeMinutes} minutes: the source is not producing backups.`,
            {
                metric: metric('SourceBackupAgeMinutes', 'Maximum'),
                threshold: props.maxSourceAgeMinutes,
                comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                evaluationPeriods: props.unhealthyChecks,
                datapointsToAlarm: props.unhealthyChecks,
                treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
            },
        );
        alarm('CheckErrorsAlarm', 'check-errors', 'The replication check function failed. Check its logs.', {
            metric: check.metricErrors({ period }),
            threshold: 0,
            comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
            evaluationPeriods: 1,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        });
    }
}
