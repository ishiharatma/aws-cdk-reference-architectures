import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams, JobParams } from 'parameters/environments';
import { CALLBACK_MARGIN_SECONDS, MAX_COMMAND_LENGTH } from '../../src/shared/types';

/** Properties for {@link LambdaDurableFunctionsMicrovmsStack}. */
export interface LambdaDurableFunctionsMicrovmsStackProps extends cdk.StackProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
  readonly params: EnvParams;
}

/** Port of the in-VM agent: lifecycle hooks and the /jobs/apply endpoint. */
export const AGENT_PORT = 8080;

/** Hard upper bound of `RunMicrovm.maximumDurationInSeconds` (8 hours). */
export const MICROVM_MAX_LIFETIME_SECONDS = 28_800;

/** Seconds added to a MicroVM's lifetime for boot, suspend, resume and termination. */
const LIFETIME_MARGIN_SECONDS = 300;

/** MicroVM lifetime settings derived from the job timing. */
export interface MicrovmLifetime {
  /** `maximumDurationInSeconds`: running and suspended time together. */
  readonly maximumDurationSeconds: number;
  /** `idlePolicy.maxIdleDurationSeconds`: longer than any command, so a job is never idled out. */
  readonly maxIdleSeconds: number;
  /**
   * `idlePolicy.suspendedDurationSeconds`: longer than the approval wait. Observed not to end a MicroVM
   * suspended with SuspendMicrovm, so `maximumDurationSeconds` is the real backstop.
   */
  readonly suspendedSeconds: number;
}

/**
 * One MicroVM lives through plan, approval and apply, and a MicroVM lives at most 8 hours.
 * Durable functions could wait up to a year; the MicroVM is what bounds the approval wait.
 */
export function microvmLifetime(job: JobParams): MicrovmLifetime {
  const maximumDurationSeconds =
    (job.planTimeoutMinutes + job.approvalTimeoutMinutes + job.applyTimeoutMinutes) * 60 +
    2 * CALLBACK_MARGIN_SECONDS +
    LIFETIME_MARGIN_SECONDS;
  if (maximumDurationSeconds > MICROVM_MAX_LIFETIME_SECONDS) {
    throw new Error(
      `job timeouts need a ${maximumDurationSeconds}s MicroVM lifetime; Lambda MicroVMs allows at most ` +
        `${MICROVM_MAX_LIFETIME_SECONDS}s. Shorten job.approvalTimeoutMinutes.`
    );
  }
  return {
    maximumDurationSeconds,
    maxIdleSeconds:
      Math.max(job.planTimeoutMinutes, job.applyTimeoutMinutes) * 60 + CALLBACK_MARGIN_SECONDS,
    suspendedSeconds: job.approvalTimeoutMinutes * 60 + LIFETIME_MARGIN_SECONDS,
  };
}

/**
 * Sandbox jobs: a Lambda durable function orchestrates a Lambda MicroVM.
 *
 *   Client --IAM--> API Gateway
 *     POST /jobs                  -> StartJob  --async invoke (live alias, execution name)--> Workflow (durable)
 *     GET  /jobs/{id}             -> GetJob    -> DynamoDB (status projection)
 *     POST /jobs/{id}/decision    -> SubmitDecision --SendDurableExecutionCallbackSuccess--> Workflow resumes
 *
 *   Workflow: RunMicrovm (plan order in the /run hook payload) -> callback from the in-VM agent
 *             -> SuspendMicrovm -> approval callback -> ResumeMicrovm + POST /jobs/apply
 *             -> callback from the agent -> TerminateMicrovm
 *   MicroVM agent -> SendDurableExecutionCallback{Heartbeat,Success,Failure} (execution role)
 *   Ops: EventBridge "Durable Execution Status Change" (FAILED/TIMED_OUT/STOPPED) + DLQ -> alert topic
 */
export class LambdaDurableFunctionsMicrovmsStack extends cdk.Stack {
  /** The durable workflow function (unqualified; invoke it through {@link workflowAlias}). */
  public readonly workflowFunction: lambda.IFunction;
  /** `live` alias that new executions start on. */
  public readonly workflowAlias: lambda.IAlias;
  /** IAM-authorized REST API. */
  public readonly api: apigateway.IRestApi;
  /** The sandbox MicroVM image. */
  public readonly microvmImage: lambda.CfnMicrovmImage;

  /** Creates the sandbox job resources. */
  constructor(scope: Construct, id: string, props: LambdaDurableFunctionsMicrovmsStackProps) {
    super(scope, id, props);

    const { project, environment, isAutoDeleteObject, params } = props;
    const removalPolicy = isAutoDeleteObject ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN;
    const namePrefix = `${project}-${environment}-ldfm`;
    const srcDir = path.join(__dirname, '..', '..', 'src');

    const lifetime = microvmLifetime(params.job);
    if (params.workflow.executionTimeoutDays * 86_400 <= lifetime.maximumDurationSeconds) {
      throw new Error('workflow.executionTimeoutDays must be longer than the MicroVM lifetime');
    }

    // ---- Status projection ---------------------------------------------------
    const jobsTable = new dynamodb.Table(this, 'JobsTable', {
      tableName: `${namePrefix}-jobs`,
      partitionKey: { name: 'jobId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy,
    });

    // ---- Alerts --------------------------------------------------------------
    // A customer managed key, because EventBridge and CloudWatch alarms cannot publish to
    // topics encrypted with the AWS managed aws/sns key.
    const topicKey = new kms.Key(this, 'TopicKey', {
      alias: `alias/${namePrefix}-topics`,
      description: `${namePrefix} SNS topic encryption`,
      enableKeyRotation: true,
      removalPolicy,
    });
    for (const service of ['events.amazonaws.com', 'cloudwatch.amazonaws.com']) {
      topicKey.addToResourcePolicy(
        new iam.PolicyStatement({
          principals: [new iam.ServicePrincipal(service)],
          actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
        })
      );
    }
    const alertTopic = new sns.Topic(this, 'AlertTopic', {
      topicName: `${namePrefix}-alerts`,
      masterKey: topicKey,
      enforceSSL: true,
    });
    // enforceSSL creates a topic policy, which replaces the SNS default policy that lets alarms of this account
    // publish. SnsAction does not add a statement, so without this one every alarm action is denied.
    alertTopic.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'AllowCloudWatchAlarmsPublish',
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['sns:Publish'],
      resources: [alertTopic.topicArn],
      conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
    }));
    params.alertEmails?.forEach((email) =>
      alertTopic.addSubscription(new subscriptions.EmailSubscription(email))
    );

    const makeLogGroup = (idPrefix: string, logGroupName?: string): logs.LogGroup =>
      new logs.LogGroup(this, `${idPrefix}LogGroup`, {
        logGroupName,
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy,
      });

    // ---- Durable workflow function (created first: the MicroVM role refers to it) ----
    // Lambda does not retry a failed durable execution started asynchronously; the DLQ keeps
    // the original event of every execution that ends FAILED, STOPPED or TIMED_OUT.
    const workflowDlq = new sqs.Queue(this, 'WorkflowDlq', {
      queueName: `${namePrefix}-workflow-dlq`,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
      removalPolicy,
    });

    const commonProps = {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      bundling: { minify: true },
    } satisfies Partial<lambdaNodejs.NodejsFunctionProps>;
    // The durable execution APIs and the Lambda MicroVMs client are newer than the SDK the
    // runtime provides; bundle them instead.
    const bundleAwsSdk = { ...commonProps.bundling, bundleAwsSDK: true };

    const workflowFunction = new lambdaNodejs.NodejsFunction(this, 'WorkflowFunction', {
      ...commonProps,
      functionName: `${namePrefix}-sandbox-job-workflow`,
      description: 'Durable sandbox job workflow (invoke through the live alias only)',
      entry: path.join(srcDir, 'handlers', 'sandbox-job-workflow.ts'),
      handler: 'handler',
      bundling: bundleAwsSdk,
      // Per invocation. Waits for the agent and the approver suspend the function and do not count.
      timeout: cdk.Duration.seconds(params.workflow.invocationTimeoutSeconds),
      durableConfig: {
        executionTimeout: cdk.Duration.days(params.workflow.executionTimeoutDays),
        retentionPeriod: cdk.Duration.days(params.workflow.retentionDays),
      },
      deadLetterQueue: workflowDlq,
      // An execution resumes on the version it started on, possibly hours later. Keep old
      // versions when a deploy publishes a new one, or their in-flight executions break.
      currentVersionOptions: { removalPolicy: cdk.RemovalPolicy.RETAIN },
      logGroup: makeLogGroup('Workflow'),
    });
    this.workflowFunction = workflowFunction;
    jobsTable.grants.readWriteData(workflowFunction);
    // Callback APIs are authorized against the durable execution ARN
    // (<function-arn>:<version>/durable-execution/...), so the unqualified ARN never matches.
    const durableExecutionArns = `${workflowFunction.functionArn}:*`;

    // ---- Sandbox MicroVM image -------------------------------------------------
    const imageAsset = new s3assets.Asset(this, 'MicrovmImageAsset', {
      path: path.join(srcDir, 'microvm-image'),
    });
    const microvmPrincipal = new iam.ServicePrincipal('lambda.amazonaws.com');

    const buildRole = new iam.Role(this, 'MicrovmImageBuildRole', {
      assumedBy: microvmPrincipal,
      description: 'Assumed by Lambda MicroVMs while building the sandbox image',
    });
    imageAsset.bucket.grantRead(buildRole);

    // What a running sandbox may do: report on the durable callbacks of this one workflow.
    // Job commands run as another user with an empty environment and never see these credentials.
    const executionRole = new iam.Role(this, 'MicrovmExecutionRole', {
      assumedBy: microvmPrincipal,
      description: 'Assumed by sandbox MicroVMs; the agent completes durable callbacks with it',
    });
    executionRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'lambda:SendDurableExecutionCallbackSuccess',
          'lambda:SendDurableExecutionCallbackFailure',
          'lambda:SendDurableExecutionCallbackHeartbeat',
        ],
        resources: [durableExecutionArns],
      })
    );

    // Build logs and the runtime logs of every sandbox (passed as `logging` at RunMicrovm).
    const microvmLogGroup = makeLogGroup('Microvm', `/lambda-microvms/${namePrefix}-sandbox`);
    microvmLogGroup.grants.write(buildRole);
    microvmLogGroup.grants.write(executionRole);

    // AWS-managed connector: outbound internet access without a VPC or NAT gateway. The agent
    // needs it to reach the Lambda API; job commands get it too (see README, Security).
    const internetEgressArn = `arn:${this.partition}:lambda:${this.region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS`;

    const microvmImage = new lambda.CfnMicrovmImage(this, 'SandboxImage', {
      name: `${namePrefix}-sandbox`,
      description: 'Sandbox for durable-function jobs: an agent that runs plan/apply commands',
      baseImageArn: params.microvm.baseImageArn,
      baseImageVersion: params.microvm.baseImageVersion,
      buildRoleArn: buildRole.roleArn,
      codeArtifact: { uri: imageAsset.s3ObjectUrl },
      cpuConfigurations: [{ architecture: params.microvm.architecture ?? 'ARM_64' }],
      egressNetworkConnectors: [internetEgressArn],
      environmentVariables: [{ key: 'CALLBACK_REGION', value: this.region }],
      hooks: {
        microvmHooks: {
          run: 'ENABLED',
          runTimeoutInSeconds: 30,
          suspend: 'ENABLED',
          suspendTimeoutInSeconds: 15,
          resume: 'ENABLED',
          resumeTimeoutInSeconds: 15,
          terminate: 'ENABLED',
          terminateTimeoutInSeconds: 15,
        },
        microvmImageHooks: {
          ready: 'ENABLED',
          readyTimeoutInSeconds: 60,
          validate: 'ENABLED',
          validateTimeoutInSeconds: 60,
        },
        port: AGENT_PORT,
      },
      logging: { cloudWatch: { logGroup: microvmLogGroup.logGroupName } },
      resources: [{ minimumMemoryInMiB: params.microvm.minimumMemoryInMiB ?? 1024 }],
      // The agent (root) installs a policy-routing rule that keeps job commands (uid 1000) away from the
      // metadata endpoint, which serves the execution role credentials to any process (verified).
      // Without elevated capabilities network changes fail with "Permission denied (you must be root)".
      // `ALL` is the only supported value and applies inside the VM boundary only; job commands
      // run as a non-root user and do not get these capabilities.
      additionalOsCapabilities: ['ALL'],
    });
    microvmImage.node.addDependency(buildRole, microvmLogGroup);
    this.microvmImage = microvmImage;

    // ---- What the workflow may do with MicroVMs ------------------------------------
    const env: Record<string, string> = {
      TABLE_NAME: jobsTable.tableName,
      MICROVM_IMAGE_ARN: microvmImage.attrImageArn,
      MICROVM_EXECUTION_ROLE_ARN: executionRole.roleArn,
      MICROVM_EGRESS_CONNECTORS: internetEgressArn,
      MICROVM_LOG_GROUP: microvmLogGroup.logGroupName,
      MICROVM_AGENT_PORT: String(AGENT_PORT),
      MICROVM_MAX_DURATION_SECONDS: String(lifetime.maximumDurationSeconds),
      MICROVM_MAX_IDLE_SECONDS: String(lifetime.maxIdleSeconds),
      MICROVM_SUSPENDED_SECONDS: String(lifetime.suspendedSeconds),
      PLAN_TIMEOUT_MINUTES: String(params.job.planTimeoutMinutes),
      APPROVAL_TIMEOUT_MINUTES: String(params.job.approvalTimeoutMinutes),
      APPLY_TIMEOUT_MINUTES: String(params.job.applyTimeoutMinutes),
      HEARTBEAT_INTERVAL_SECONDS: String(params.job.heartbeatIntervalSeconds),
    };
    Object.entries(env).forEach(([key, value]) => workflowFunction.addEnvironment(key, value));

    // MicroVM IDs exist only after RunMicrovm, so the data-plane actions cannot name a resource.
    // The prefix is `lambda:`, not `lambda-microvms:`.
    workflowFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'MicrovmDataPlane',
        actions: [
          'lambda:RunMicrovm',
          'lambda:GetMicrovm',
          'lambda:SuspendMicrovm',
          'lambda:ResumeMicrovm',
          'lambda:TerminateMicrovm',
          'lambda:CreateMicrovmAuthToken',
        ],
        resources: ['*'],
      })
    );
    executionRole.grants.passRole(workflowFunction.grantPrincipal);
    // RunMicrovm passes the egress connector and implicitly attaches the AWS-managed ingress
    // connector (HTTP_INGRESS); both need lambda:PassNetworkConnector.
    workflowFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['lambda:PassNetworkConnector'],
        resources: [
          `arn:${this.partition}:lambda:${this.region}:aws:network-connector:aws-network-connector:*`,
        ],
      })
    );

    // Published after the environment and policy are complete.
    this.workflowAlias = new lambda.Alias(this, 'WorkflowLiveAlias', {
      aliasName: 'live',
      version: workflowFunction.currentVersion,
      description: 'New executions start on the version this alias points to',
    });

    // ---- API handlers --------------------------------------------------------
    const startJobFn = new lambdaNodejs.NodejsFunction(this, 'StartJobFunction', {
      ...commonProps,
      functionName: `${namePrefix}-start-job`,
      entry: path.join(srcDir, 'handlers', 'start-job.ts'),
      handler: 'handler',
      bundling: bundleAwsSdk,
      timeout: cdk.Duration.seconds(10),
      environment: {
        WORKFLOW_FUNCTION_ARN: this.workflowAlias.functionArn,
        TABLE_NAME: jobsTable.tableName,
      },
      logGroup: makeLogGroup('StartJob'),
    });
    this.workflowAlias.grantInvoke(startJobFn);
    // Read-only: detects a reused Idempotency-Key before invoking (the workflow owns all writes).
    jobsTable.grants.readData(startJobFn);

    const getJobFn = new lambdaNodejs.NodejsFunction(this, 'GetJobFunction', {
      ...commonProps,
      functionName: `${namePrefix}-get-job`,
      entry: path.join(srcDir, 'handlers', 'get-job.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(10),
      environment: { TABLE_NAME: jobsTable.tableName },
      logGroup: makeLogGroup('GetJob'),
    });
    jobsTable.grants.readData(getJobFn);

    const submitDecisionFn = new lambdaNodejs.NodejsFunction(this, 'SubmitDecisionFunction', {
      ...commonProps,
      functionName: `${namePrefix}-submit-decision`,
      entry: path.join(srcDir, 'handlers', 'submit-decision.ts'),
      handler: 'handler',
      bundling: bundleAwsSdk,
      timeout: cdk.Duration.seconds(10),
      environment: { TABLE_NAME: jobsTable.tableName },
      logGroup: makeLogGroup('SubmitDecision'),
    });
    jobsTable.grants.readWriteData(submitDecisionFn);
    submitDecisionFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['lambda:SendDurableExecutionCallbackSuccess'],
        resources: [durableExecutionArns],
      })
    );

    // ---- REST API (IAM auth) ---------------------------------------------------
    const api = new apigateway.RestApi(this, 'JobsApi', {
      restApiName: `${namePrefix}-jobs-api`,
      description: 'Sandbox jobs run in Lambda MicroVMs, orchestrated by a Lambda durable function',
      cloudWatchRole: true,
      cloudWatchRoleRemovalPolicy: removalPolicy,
      defaultMethodOptions: { authorizationType: apigateway.AuthorizationType.IAM },
      deployOptions: {
        stageName: environment,
        loggingLevel: apigateway.MethodLoggingLevel.INFO,
        metricsEnabled: true,
        throttlingRateLimit: params.apiThrottle.rateLimit,
        throttlingBurstLimit: params.apiThrottle.burstLimit,
        accessLogDestination: new apigateway.LogGroupLogDestination(makeLogGroup('ApiAccess')),
        accessLogFormat: apigateway.AccessLogFormat.jsonWithStandardFields(),
      },
    });
    this.api = api;

    const validator = api.addRequestValidator('BodyValidator', {
      requestValidatorName: 'validate-body',
      validateRequestBody: true,
      validateRequestParameters: true,
    });
    const commandSchema: apigateway.JsonSchema = {
      type: apigateway.JsonSchemaType.STRING,
      minLength: 1,
      maxLength: MAX_COMMAND_LENGTH,
    };
    const createJobModel = api.addModel('CreateJobModel', {
      contentType: 'application/json',
      schema: {
        type: apigateway.JsonSchemaType.OBJECT,
        required: ['planCommand', 'applyCommand'],
        additionalProperties: false,
        properties: { planCommand: commandSchema, applyCommand: commandSchema },
      },
    });
    const decisionModel = api.addModel('DecisionModel', {
      contentType: 'application/json',
      schema: {
        type: apigateway.JsonSchemaType.OBJECT,
        required: ['approved'],
        additionalProperties: false,
        properties: {
          approved: { type: apigateway.JsonSchemaType.BOOLEAN },
          comment: { type: apigateway.JsonSchemaType.STRING, maxLength: 1000 },
        },
      },
    });

    const jobs = api.root.addResource('jobs');
    jobs.addMethod('POST', new apigateway.LambdaIntegration(startJobFn), {
      requestValidator: validator,
      requestModels: { 'application/json': createJobModel },
      requestParameters: { 'method.request.header.Idempotency-Key': false },
    });
    const job = jobs.addResource('{jobId}');
    job.addMethod('GET', new apigateway.LambdaIntegration(getJobFn), {
      requestValidator: validator,
    });
    job.addResource('decision').addMethod('POST', new apigateway.LambdaIntegration(submitDecisionFn), {
      requestValidator: validator,
      requestModels: { 'application/json': decisionModel },
    });

    // ---- Operations ------------------------------------------------------------
    // The trailing ':' keeps the prefix from also matching e.g. "<name>-v2".
    new events.Rule(this, 'WorkflowFailedRule', {
      ruleName: `${namePrefix}-workflow-failed`,
      description: 'Durable executions of the sandbox job workflow that ended abnormally',
      eventPattern: {
        source: ['aws.lambda'],
        detailType: ['Durable Execution Status Change'],
        detail: {
          status: ['FAILED', 'TIMED_OUT', 'STOPPED'],
          functionArn: events.Match.prefix(`${workflowFunction.functionArn}:`),
        },
      },
      targets: [new targets.SnsTopic(alertTopic)],
    });

    new cloudwatch.Alarm(this, 'WorkflowDlqAlarm', {
      alarmName: `${namePrefix}-workflow-dlq-not-empty`,
      alarmDescription: 'Original events of failed durable executions are waiting in the DLQ',
      metric: workflowDlq.metricApproximateNumberOfMessagesVisible({
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(alertTopic));

    // ---- Outputs ---------------------------------------------------------------
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.url, description: 'REST API base URL (IAM auth)' });
    new cdk.CfnOutput(this, 'WorkflowFunctionName', { value: workflowFunction.functionName });
    new cdk.CfnOutput(this, 'WorkflowAliasArn', {
      value: this.workflowAlias.functionArn,
      description: 'Qualified ARN used to start executions',
    });
    new cdk.CfnOutput(this, 'JobsTableName', { value: jobsTable.tableName });
    new cdk.CfnOutput(this, 'MicrovmImageArn', { value: microvmImage.attrImageArn });
    new cdk.CfnOutput(this, 'MicrovmLogGroupName', { value: microvmLogGroup.logGroupName });
    new cdk.CfnOutput(this, 'WorkflowDlqUrl', { value: workflowDlq.queueUrl });
  }
}
