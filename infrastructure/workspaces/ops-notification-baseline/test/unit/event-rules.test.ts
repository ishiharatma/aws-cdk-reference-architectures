import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStage, testParams } from 'test/helpers';

/** Resources of a template, as returned by `findResources`. */
type Resources = Record<string, { Properties: Record<string, unknown> }>;

/** Target of a synthesized rule. */
interface RuleTarget {
    DeadLetterConfig?: unknown;
    RetryPolicy?: unknown;
    InputTransformer?: { InputTemplate: string; InputPathsMap: Record<string, string> };
}

/** Rule properties by rule name. */
function rulesByName(template: Template): Record<string, Record<string, unknown>> {
    const rules = template.findResources('AWS::Events::Rule') as Resources;
    return Object.fromEntries(Object.values(rules).map((r) => [r.Properties.Name as string, r.Properties]));
}

describe('OpsEventRulesConstruct (home region)', () => {
    const template = Template.fromStack(buildStage().homeStack);
    const rules = rulesByName(template);

    test('the enabled notifications have one rule each', () => {
        expect(Object.keys(rules).sort()).toEqual([
            'example-test-ops-acm-certificate-expiration',
            'example-test-ops-backup-job-failure',
            'example-test-ops-ec2-instance-state',
            'example-test-ops-guard-duty-finding',
            'example-test-ops-health-issue',
            'example-test-ops-health-scheduled-change',
            'example-test-ops-rds-event',
            'example-test-ops-root-sign-in',
        ]);
    });

    test('every target has a readable message, retries and the dead-letter queue', () => {
        for (const [name, rule] of Object.entries(rules)) {
            const targets = rule.Targets as RuleTarget[];
            expect(targets).toHaveLength(1);
            const target = targets[0];
            expect(target.DeadLetterConfig).toEqual({ Arn: { 'Fn::GetAtt': [expect.stringMatching(/^NotificationDeadLetterQueue/), 'Arn'] } });
            expect(target.RetryPolicy).toEqual({ MaximumRetryAttempts: 8, MaximumEventAgeInSeconds: 86400 });
            const text = target.InputTransformer?.InputTemplate ?? '';
            expect(text).toMatch(/^"\[(CRITICAL|HIGH|MEDIUM|LOW)\] /);
            expect(text).toContain('"Account: <account> / Region: <region>"');
            expect(text).toContain('What to do: ');
            expect(target.InputTransformer?.InputPathsMap.region).toBe('$.region');
            expect(name).toMatch(/^example-test-ops-/);
        }
    });

    test('GuardDuty findings are filtered with a numeric severity match', () => {
        expect(rules['example-test-ops-guard-duty-finding'].EventPattern).toEqual({
            source: ['aws.guardduty'],
            'detail-type': ['GuardDuty Finding'],
            detail: { severity: [{ numeric: ['>=', 7] }] },
        });
    });

    test('AWS Health issues and scheduled changes are separate rules', () => {
        expect(rules['example-test-ops-health-issue'].EventPattern).toEqual({
            source: ['aws.health'],
            'detail-type': ['AWS Health Event'],
            detail: { eventTypeCategory: ['issue'] },
        });
        expect(rules['example-test-ops-health-scheduled-change'].EventPattern).toEqual({
            source: ['aws.health'],
            'detail-type': ['AWS Health Event'],
            detail: { eventTypeCategory: ['scheduledChange'] },
        });
    });

    test('Backup, ACM, RDS and root sign-in patterns', () => {
        expect(rules['example-test-ops-backup-job-failure'].EventPattern).toEqual({
            source: ['aws.backup'],
            'detail-type': ['Backup Job State Change', 'Copy Job State Change', 'Restore Job State Change'],
            detail: { state: ['FAILED', 'ABORTED', 'EXPIRED'] },
        });
        expect(rules['example-test-ops-acm-certificate-expiration'].EventPattern).toEqual({
            source: ['aws.acm'],
            'detail-type': ['ACM Certificate Approaching Expiration'],
        });
        expect(rules['example-test-ops-rds-event'].EventPattern).toEqual({
            source: ['aws.rds'],
            'detail-type': ['RDS DB Instance Event', 'RDS DB Cluster Event'],
            detail: { EventCategories: ['failure', 'failover', 'low storage'] },
        });
        expect(rules['example-test-ops-root-sign-in'].EventPattern).toEqual({
            source: ['aws.signin'],
            'detail-type': ['AWS Console Sign In via CloudTrail'],
            detail: { userIdentity: { type: ['Root'] } },
        });
    });

    test('the dead-letter queue policy lets each rule send to it', () => {
        template.hasResourceProperties('AWS::SQS::QueuePolicy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Action: 'sqs:SendMessage',
                        Principal: { Service: 'events.amazonaws.com' },
                        Condition: { ArnEquals: { 'aws:SourceArn': { 'Fn::GetAtt': [Match.stringLikeRegexp('^RulesGuardDutyFinding'), 'Arn'] } } },
                    }),
                ]),
            },
        });
    });
});

describe('OpsEventRulesConstruct options', () => {
    test('Security Hub critical findings are notified only when enabled, with array paths in the message', () => {
        const off = rulesByName(Template.fromStack(buildStage().homeStack));
        expect(off['example-test-ops-security-hub-critical']).toBeUndefined();

        const on = rulesByName(Template.fromStack(buildStage(testParams((p) => ({ ...p, securityHubCritical: true }))).homeStack));
        const rule = on['example-test-ops-security-hub-critical'];
        expect(rule.EventPattern).toEqual({
            source: ['aws.securityhub'],
            'detail-type': ['Security Hub Findings - Imported'],
            detail: { findings: { Severity: { Label: ['CRITICAL'] }, Workflow: { Status: ['NEW'] }, RecordState: ['ACTIVE'] } },
        });
        const paths = (rule.Targets as RuleTarget[])[0].InputTransformer?.InputPathsMap ?? {};
        expect(Object.values(paths)).toContain('$.detail.findings[0].Resources[0].Id');
    });

    test('EC2, RDS and GuardDuty rules are omitted when their parameter is undefined', () => {
        const rules = rulesByName(
            Template.fromStack(
                buildStage(
                    testParams((p) => ({ ...p, ec2InstanceStates: undefined, rdsEventCategories: undefined, guardDutyMinSeverity: undefined })),
                ).homeStack,
            ),
        );
        expect(Object.keys(rules).sort()).toEqual([
            'example-test-ops-acm-certificate-expiration',
            'example-test-ops-backup-job-failure',
            'example-test-ops-health-issue',
            'example-test-ops-health-scheduled-change',
            'example-test-ops-root-sign-in',
        ]);
    });
});
