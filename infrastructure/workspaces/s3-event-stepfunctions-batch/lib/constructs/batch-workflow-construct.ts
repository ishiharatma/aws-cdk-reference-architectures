import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';

/** Props for {@link BatchWorkflowConstruct}. */
export interface BatchWorkflowConstructProps {
    readonly prefix: string;
    readonly instanceId: string;
    readonly documentName: string;
    readonly commandLogGroup: logs.ILogGroup;
    readonly deliveryTimeoutSeconds: number;
    readonly pollIntervalSeconds: number;
    readonly executionTimeoutMinutes: number;
    readonly logRetention: logs.RetentionDays;
}

/**
 * State machine that runs one batch on the batch server and waits for it.
 *
 * Run Command has no `.sync` integration, so the workflow sends the command, then polls
 * `GetCommandInvocation` until the command leaves the Pending/InProgress/Delayed states.
 * The execution fails when the command fails, is cancelled or times out, which the alarms report.
 */
export class BatchWorkflowConstruct extends Construct {
    /** The state machine */
    public readonly stateMachine: sfn.IStateMachine;

    /** Creates the state machine and its log group. */
    constructor(scope: Construct, id: string, props: BatchWorkflowConstructProps) {
        super(scope, id);
        const stack = cdk.Stack.of(this);

        const sendCommand = new tasks.CallAwsService(this, 'SendCommand', {
            service: 'ssm',
            action: 'sendCommand',
            parameters: {
                DocumentName: props.documentName,
                InstanceIds: [props.instanceId],
                // Only limits the wait until the agent starts the command. The run time is limited by the document.
                TimeoutSeconds: props.deliveryTimeoutSeconds,
                Parameters: {
                    'bucket.$': 'States.Array($.bucket)',
                    'key.$': 'States.Array($.key)',
                },
                CloudWatchOutputConfig: {
                    CloudWatchOutputEnabled: true,
                    CloudWatchLogGroupName: props.commandLogGroup.logGroupName,
                },
                // A comment is limited to 100 characters, so use the event ID instead of the key (up to 1024 bytes).
                Comment: sfn.JsonPath.format('batch for S3 event {}', sfn.JsonPath.stringAt('$.eventId')),
            },
            iamResources: [
                stack.formatArn({ service: 'ssm', resource: 'document', resourceName: props.documentName }),
                stack.formatArn({ service: 'ec2', resource: 'instance', resourceName: props.instanceId }),
            ],
            resultSelector: { 'commandId.$': '$.Command.CommandId' },
            resultPath: '$.command',
        });

        const wait = new sfn.Wait(this, 'WaitForCommand', {
            time: sfn.WaitTime.duration(cdk.Duration.seconds(props.pollIntervalSeconds)),
        });

        const getInvocation = new tasks.CallAwsService(this, 'GetCommandInvocation', {
            service: 'ssm',
            action: 'getCommandInvocation',
            parameters: {
                'CommandId.$': '$.command.commandId',
                InstanceId: props.instanceId,
            },
            // GetCommandInvocation does not support resource-level permissions.
            iamResources: ['*'],
            iamAction: 'ssm:GetCommandInvocation',
            resultSelector: { 'status.$': '$.Status', 'statusDetails.$': '$.StatusDetails' },
            resultPath: '$.invocation',
        });
        // Right after SendCommand the invocation may not exist yet.
        getInvocation.addRetry({
            errors: ['Ssm.InvocationDoesNotExistException'],
            interval: cdk.Duration.seconds(5),
            maxAttempts: 5,
            backoffRate: 2,
        });

        const succeeded = new sfn.Succeed(this, 'BatchSucceeded');
        const failed = new sfn.Fail(this, 'BatchFailed', {
            error: 'BatchFailed',
            causePath: sfn.JsonPath.format(
                'Run Command ended with {} ({})',
                sfn.JsonPath.stringAt('$.invocation.status'),
                sfn.JsonPath.stringAt('$.invocation.statusDetails'),
            ),
        });

        const checkStatus = new sfn.Choice(this, 'CheckCommandStatus')
            .when(sfn.Condition.stringEquals('$.invocation.status', 'Success'), succeeded)
            .when(
                sfn.Condition.or(
                    sfn.Condition.stringEquals('$.invocation.status', 'Pending'),
                    sfn.Condition.stringEquals('$.invocation.status', 'InProgress'),
                    sfn.Condition.stringEquals('$.invocation.status', 'Delayed'),
                ),
                wait,
            )
            .otherwise(failed);

        const definition = sendCommand.next(wait).next(getInvocation).next(checkStatus);

        const logGroup = new logs.LogGroup(this, 'StateMachineLogGroup', {
            logGroupName: `/aws/vendedlogs/states/${props.prefix}-batch`,
            retention: props.logRetention,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        this.stateMachine = new sfn.StateMachine(this, 'StateMachine', {
            stateMachineName: `${props.prefix}-batch`,
            definitionBody: sfn.DefinitionBody.fromChainable(definition),
            timeout: cdk.Duration.minutes(props.executionTimeoutMinutes),
            tracingEnabled: true,
            // ALL keeps every state transition; execution data (object keys) stays out of the logs.
            logs: { destination: logGroup, level: sfn.LogLevel.ALL, includeExecutionData: false },
        });
    }
}
