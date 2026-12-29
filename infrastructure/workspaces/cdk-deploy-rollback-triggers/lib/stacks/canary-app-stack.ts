import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';
import {
  CanarySettings,
  MAX_DEPLOY_DELAY_SECONDS,
  canaryNames,
  resolveCanarySettings,
} from 'lib/canary-settings';

/** Properties for {@link CanaryAppStack}. */
export interface CanaryAppStackProps extends cdk.StackProps {
  readonly project: string;
  readonly environment: Environment;
  readonly envParams: EnvParams;
  readonly canary: CanarySettings;
}

/**
 * The canary. Fails on every invocation when FAILURE_MODE is `error`.
 * The schedule invokes it asynchronously; the thrown error is what the Errors metric counts.
 */
const CANARY_CODE = `
import os

def handler(event, context):
    mode = os.environ["FAILURE_MODE"]
    revision = os.environ["REVISION"]
    if mode == "error":
        raise RuntimeError(f"Injected failure (revision {revision})")
    print(f"healthy (revision {revision})")
    return {"status": "ok", "revision": revision}
`;

/**
 * Custom resource handler that only waits. It answers CloudFormation itself (no provider framework),
 * always answers, even on a bad value, so that a mistake never leaves the stack waiting an hour.
 */
const DELAY_CODE = `
import json
import time
import urllib.request

MAX_SECONDS = ${MAX_DEPLOY_DELAY_SECONDS}

def respond(event, context, status, reason):
    body = json.dumps({
        "Status": status,
        "Reason": reason,
        "PhysicalResourceId": "deployment-delay",
        "StackId": event["StackId"],
        "RequestId": event["RequestId"],
        "LogicalResourceId": event["LogicalResourceId"],
        "Data": {},
    }).encode()
    request = urllib.request.Request(
        event["ResponseURL"], data=body, method="PUT",
        headers={"Content-Type": "", "Content-Length": str(len(body))},
    )
    urllib.request.urlopen(request, timeout=30)

def handler(event, context):
    status, reason = "SUCCESS", "ok"
    try:
        if event["RequestType"] in ("Create", "Update"):
            seconds = int(event["ResourceProperties"].get("DelaySeconds", "0"))
            seconds = max(0, min(seconds, MAX_SECONDS))
            print(f"{event['RequestType']}: sleeping {seconds} s")
            time.sleep(seconds)
    except Exception as error:
        status, reason = "FAILED", str(error)[:200]
    respond(event, context, status, reason)
`;

/**
 * A Lambda function invoked every minute, plus a custom resource that can hold the stack operation
 * open for a while. This is the stack that is deployed with `--rollback-trigger-alarm-arns`.
 *
 * The alarms live in {@link RollbackAlarmsStack}: CloudFormation fails the whole operation when a
 * trigger alarm does not exist, so they must exist before this stack is created or updated.
 */
export class CanaryAppStack extends cdk.Stack {
  public readonly canaryFunction: lambda.IFunction;
  public readonly schedule: events.IRule;
  public readonly deploymentDelay: cdk.CustomResource;

  /** Creates the canary, its schedule and the deployment-delay custom resource. */
  constructor(scope: Construct, id: string, props: CanaryAppStackProps) {
    super(scope, id, props);
    const p = props.envParams;
    // Validate again, so that a stack built without bin/ (tests, other apps) gets the same checks.
    const canary = resolveCanarySettings(props.canary);
    const names = canaryNames(props.project, props.environment);

    const retention = p.logRetentionDays as logs.RetentionDays;
    if (!Object.values(logs.RetentionDays).includes(retention)) {
      throw new Error(
        `logRetentionDays ${p.logRetentionDays} is not a retention CloudWatch Logs accepts`
      );
    }

    // ----- Canary ----------------------------------------------------------------------
    const canaryFn = this.createFunction('Canary', {
      functionName: names.functionName,
      description: 'Rollback-trigger canary: fails on purpose when FAILURE_MODE=error',
      code: CANARY_CODE,
      timeout: cdk.Duration.seconds(10),
      retention,
      environment: { FAILURE_MODE: canary.failureMode, REVISION: canary.revision },
    });
    this.canaryFunction = canaryFn;

    // Invoke every minute so that both alarms always have data while the canary is healthy.
    const schedule = new events.Rule(this, 'Schedule', {
      ruleName: names.ruleName,
      description: 'Invokes the rollback-trigger canary every minute',
      schedule: events.Schedule.rate(cdk.Duration.minutes(1)),
      // `stop` disables the rule: no invocation, so no data, so only a "missing data is breaching"
      // alarm notices it.
      enabled: canary.failureMode !== 'stop',
      targets: [new targets.LambdaFunction(canaryFn, { retryAttempts: 0 })],
    });
    this.schedule = schedule;

    // ----- Deployment delay ------------------------------------------------------------
    const delayFn = this.createFunction('DeploymentDelayHandler', {
      functionName: names.delayFunctionName,
      description: 'Holds the stack operation open for DelaySeconds (rollback-trigger tests)',
      code: DELAY_CODE,
      timeout: cdk.Duration.seconds(MAX_DEPLOY_DELAY_SECONDS + 60),
      retention,
      environment: {},
    });

    this.deploymentDelay = new cdk.CustomResource(this, 'DeploymentDelay', {
      serviceToken: delayFn.functionArn,
      resourceType: 'Custom::DeploymentDelay',
      properties: {
        DelaySeconds: String(canary.deployDelaySeconds),
        // Included so that the resource is updated (and waits again) whenever the canary changes.
        FailureMode: canary.failureMode,
        Revision: canary.revision,
      },
    });
    // Wait only after the canary and its schedule have been updated: the delay is the window in
    // which the new (possibly broken) version runs while the stack operation is still in progress.
    this.deploymentDelay.node.addDependency(canaryFn, schedule);

    // ----- Outputs ---------------------------------------------------------------------
    new cdk.CfnOutput(this, 'CanaryFunctionName', { value: canaryFn.functionName });
    new cdk.CfnOutput(this, 'FailureMode', { value: canary.failureMode });
    new cdk.CfnOutput(this, 'DeployDelaySeconds', { value: String(canary.deployDelaySeconds) });
    new cdk.CfnOutput(this, 'Revision', { value: canary.revision });
  }

  /** A small Python function with its own log group and a role that can only write to it. */
  private createFunction(
    id: string,
    options: {
      functionName: string;
      description: string;
      code: string;
      timeout: cdk.Duration;
      retention: logs.RetentionDays;
      environment: Record<string, string>;
    }
  ): lambda.Function {
    const logGroup = new logs.LogGroup(this, `${id}LogGroup`, {
      logGroupName: `/aws/lambda/${options.functionName}`,
      retention: options.retention,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, `${id}Role`, {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `Execution role of ${options.functionName}`,
    });
    logGroup.grants.write(role);

    return new lambda.Function(this, id, {
      functionName: options.functionName,
      description: options.description,
      runtime: lambda.Runtime.PYTHON_3_15,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromInline(options.code),
      memorySize: 128,
      timeout: options.timeout,
      role,
      logGroup,
      // Asynchronous invocations are not retried, so one schedule tick is one invocation.
      retryAttempts: 0,
      environment: options.environment,
    });
  }
}
