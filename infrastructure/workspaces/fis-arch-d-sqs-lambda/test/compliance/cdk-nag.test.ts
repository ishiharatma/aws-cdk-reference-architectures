import * as cdk from 'aws-cdk-lib';
import { NagFinding, NagSuppressions, formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { Environment } from '@common/parameters/environments';
import { params } from 'parameters/environments';
import '../parameters';

import { BaseStack } from 'lib/stacks/base-stack';
import { AppStack } from 'lib/stacks/app-stack';
import { FisStack } from 'lib/stacks/fis-stack';

const defaultEnv = {
    account: '123456789012',
    region: 'ap-northeast-1',
};

const projectName = 'fis-chaos-d';
const envName: Environment = Environment.TEST;

const paramsForEnv = params[envName];
if (!paramsForEnv) {
    throw new Error(`No parameters found for environment: ${envName}`);
}
// Re-bound so the narrowed (defined) type is also visible inside the hoisted helper functions below.
const envParams = paramsForEnv;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Builds the Base, App and FIS stacks in a new app, with construct IDs prefixed by `appId`. */
function makeStacks(appId: string) {
    const app = new cdk.App();

    const baseStack = new BaseStack(app, `${appId}Base`, {
        project: projectName,
        environment: envName,
        env: defaultEnv,
        isAutoDeleteObject: true,
        terminationProtection: false,
    });

    const appStack = new AppStack(app, `${appId}App`, {
        project: projectName,
        environment: envName,
        env: defaultEnv,
        isAutoDeleteObject: true,
        terminationProtection: false,
        table: baseStack.table,
        queue: baseStack.queue,
    });

    const fisStack = new FisStack(app, `${appId}Fis`, {
        project: projectName,
        environment: envName,
        env: defaultEnv,
        terminationProtection: false,
        consumerFunction: appStack.consumerFunction,
        queue: baseStack.queue,
        fisConfigBucket: appStack.fisConfigBucket,
        alarmEmail: envParams.alarmEmail,
    });

    return { app, baseStack, appStack, fisStack };
}

// ---------------------------------------------------------------------------
// Suppression helper
// ---------------------------------------------------------------------------

/** Adds the cdk-nag suppressions that {@link BaseStack} intentionally needs. */
function suppressBaseStack(stack: BaseStack): void {
    const p = `/${stack.stackName}`;

    // PITR is intentionally disabled — this is a chaos-engineering demo table
    // that costs zero at rest. Point-in-time recovery adds cost with no benefit here.
    NagSuppressions.addResourceSuppressionsByPath(stack, `${p}/ProcessedRecordsTable/Resource`, [
        {
            id: 'AwsSolutions-DDB3',
            reason:
                'PITR is intentionally disabled for this PAY_PER_REQUEST chaos demo table. ' +
                'The table is destroyed with the stack and never holds production data.',
        },
    ]);

    // The dead-letter queue is the terminal point of the redrive chain by definition —
    // it cannot itself have a DLQ. This is exactly the scenario AwsSolutions-SQS3 exists
    // to distinguish; DLQs are the accepted exception to "every queue needs a DLQ".
    NagSuppressions.addResourceSuppressionsByPath(stack, `${p}/DeadLetterQueue/Resource`, [
        {
            id: 'AwsSolutions-SQS3',
            reason:
                'This queue IS the dead-letter queue for the main queue (see MainQueue RedrivePolicy). ' +
                'A DLQ has no further DLQ to redrive to by design.',
        },
    ]);
}

/** Adds the cdk-nag suppressions that {@link AppStack} intentionally needs. */
function suppressAppStack(stack: AppStack): void {
    const p = `/${stack.stackName}`;

    // The FIS Lambda-extension config bucket holds only transient FIS-written JSON
    // (1-day lifecycle expiry) and is not a data store — server access logging adds
    // a second bucket for no operational benefit in this reference pattern.
    NagSuppressions.addResourceSuppressionsByPath(stack, `${p}/FisConfigBucket/Resource`, [
        {
            id: 'AwsSolutions-S1',
            reason:
                'Transient FIS fault-config distribution bucket (1-day object expiry, tiny JSON ' +
                'only). Access logging would require a second bucket for no benefit here.',
        },
    ]);

    // Lambda function: AWSLambdaBasicExecutionRole is an accepted baseline for sample functions.
    // AwsSolutions-L1 fires because cdk-nag may lag behind AWS runtime releases and not yet
    // recognise Python 3.13 as the latest runtime. Python 3.13 is the most recent Lambda Python
    // runtime at the time this workspace was authored.
    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-IAM4',
                reason: 'AWSLambdaBasicExecutionRole is an accepted baseline for Lambda functions in this sample.',
                appliesTo: [
                    'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
                ],
            },
            {
                id: 'AwsSolutions-L1',
                reason:
                    'Python 3.13 is the latest available Lambda Python runtime. cdk-nag may not yet ' +
                    'recognise it as the latest due to release lag in the rule definitions.',
            },
        ],
        true,
    );

    // table.grantWriteData() and the SQS event source mapping generate wildcard permissions
    // on index/queue sub-resources (table/*, and the EventSourceMapping's own service role
    // policy for the queue). These are the standard grants CDK produces for these constructs.
    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-IAM5',
                reason:
                    'Wildcard permissions are generated by table.grantWriteData() for DynamoDB index ' +
                    'sub-resources (table/*), and by the SQS event source mapping\'s standard grant. ' +
                    'The table and queue ARNs themselves are scoped to this workspace\'s resources.',
            },
        ],
        true,
    );

    // The producer's Function URL uses AWS_IAM auth (not NONE / public), which is the
    // AwsSolutions-recommended configuration — no suppression is needed for the auth type
    // itself. CORS allowedOrigins '*' is scoped to a demo load-generation endpoint that
    // requires signed IAM requests regardless of origin, so a wildcard origin does not
    // widen access.
}

/** Adds the cdk-nag suppressions that {@link FisStack} intentionally needs. */
function suppressFisStack(stack: FisStack): void {
    // FIS log delivery requires a broad set of CloudWatch Logs management permissions;
    // there is no resource-scoped alternative for log delivery API actions.
    // The SNS alarm topic is an internal operational topic used only by CloudWatch alarm actions
    // (no external publishers). Enforcing SSL for publishers is out of scope here.
    NagSuppressions.addStackSuppressions(
        stack,
        [
            {
                id: 'AwsSolutions-IAM5',
                reason:
                    'FIS experiment logging to CloudWatch requires log delivery management actions ' +
                    '(CreateLogDelivery, ListLogDeliveries, etc.) which do not support resource-level ' +
                    'restrictions — wildcard is the only valid resource for these actions.',
            },
            {
                id: 'AwsSolutions-SNS3',
                reason:
                    'The FIS alarm topic is an internal operational topic whose only publisher is ' +
                    'the CloudWatch alarm action. No external publishers exist. ' +
                    'Enforcing SSL for publishers via an aws:SecureTransport policy is out of scope ' +
                    'for this chaos engineering reference pattern.',
            },
        ],
        true,
    );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CDK Nag AwsSolutions — BaseStack', () => {
    let findings: NagFinding[];

    beforeAll(() => {
        const { baseStack } = makeStacks('NagBase');
        suppressBaseStack(baseStack);
        findings = nagFindings(baseStack);
    });

    test('No unacknowledged Warnings', () => {
        const warnings = findings.filter((f) => f.severity === 'warning');
        expect(formatNagFindings(warnings)).toBe('');
    });

    test('No unacknowledged Errors', () => {
        const errors = findings.filter((f) => f.severity === 'error');
        expect(formatNagFindings(errors)).toBe('');
    });
});

describe('CDK Nag AwsSolutions — AppStack', () => {
    let findings: NagFinding[];

    beforeAll(() => {
        const { appStack } = makeStacks('NagApp');
        suppressAppStack(appStack);
        findings = nagFindings(appStack);
    });

    test('No unacknowledged Warnings', () => {
        const warnings = findings.filter((f) => f.severity === 'warning');
        expect(formatNagFindings(warnings)).toBe('');
    });

    test('No unacknowledged Errors', () => {
        const errors = findings.filter((f) => f.severity === 'error');
        expect(formatNagFindings(errors)).toBe('');
    });
});

describe('CDK Nag AwsSolutions — FisStack', () => {
    let findings: NagFinding[];

    beforeAll(() => {
        const { fisStack } = makeStacks('NagFis');
        suppressFisStack(fisStack);
        findings = nagFindings(fisStack);
    });

    test('No unacknowledged Warnings', () => {
        const warnings = findings.filter((f) => f.severity === 'warning');
        expect(formatNagFindings(warnings)).toBe('');
    });

    test('No unacknowledged Errors', () => {
        const errors = findings.filter((f) => f.severity === 'error');
        expect(formatNagFindings(errors)).toBe('');
    });
});
