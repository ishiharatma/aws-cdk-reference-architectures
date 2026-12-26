import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { HealthNotificationParams } from 'lib/types';

const F = events.EventField;

/** One notification rule: its event pattern and the lines of its readable message. */
interface NotificationRule {
    readonly id: string;
    readonly description: string;
    readonly severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
    readonly title: string;
    readonly eventPattern: events.EventPattern;
    /** Lines describing the resource and the event (EventField paths are filled in by the input transformer) */
    readonly lines: string[];
    /** What the reader should do */
    readonly action: string;
}

/** Props for {@link OpsEventRulesConstruct}. Every rule is optional. */
export interface OpsEventRulesConstructProps {
    /** Prefix of the rule names, e.g. `example-dev` */
    readonly namePrefix: string;
    readonly topic: sns.ITopic;
    readonly deadLetterQueue: sqs.IQueue;
    readonly health?: HealthNotificationParams;
    readonly backupJobFailures?: boolean;
    readonly acmCertificateExpiration?: boolean;
    readonly ec2InstanceStates?: string[];
    readonly rdsEventCategories?: string[];
    readonly guardDutyMinSeverity?: number;
    readonly securityHubCritical?: boolean;
    readonly rootSignIn?: boolean;
}

/**
 * EventBridge rules for account-level operations events, each with an input transformer that turns the event
 * into a short message: severity, what happened, which resource, which region and what to do.
 */
export class OpsEventRulesConstruct extends Construct {
    /** Rules created, by id */
    public readonly rules: Record<string, events.IRule> = {};

    /** Creates the enabled rules. */
    constructor(scope: Construct, id: string, props: OpsEventRulesConstructProps) {
        super(scope, id);
        for (const rule of this.definitions(props)) {
            const message = [
                `[${rule.severity}] ${rule.title}`,
                `Account: ${F.account} / Region: ${F.region}`,
                ...rule.lines,
                `Time: ${F.time}`,
                `What to do: ${rule.action}`,
            ].join('\n');
            this.rules[rule.id] = new events.Rule(this, rule.id, {
                ruleName: `${props.namePrefix}-ops-${rule.id.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}`,
                description: rule.description,
                eventPattern: rule.eventPattern,
                targets: [
                    new targets.SnsTopic(props.topic, {
                        message: events.RuleTargetInput.fromMultilineText(message),
                        deadLetterQueue: props.deadLetterQueue,
                        retryAttempts: 8,
                        maxEventAge: cdk.Duration.hours(24),
                    }),
                ],
            });
        }
    }

    /** Rule definitions for the enabled notifications. */
    private definitions(props: OpsEventRulesConstructProps): NotificationRule[] {
        const rules: NotificationRule[] = [];
        const healthLines = [
            `Service: ${F.fromPath('$.detail.service')} / Event: ${F.fromPath('$.detail.eventTypeCode')}`,
            `Affected: ${F.fromPath('$.resources')}`,
            `Start: ${F.fromPath('$.detail.startTime')}`,
            `Description: ${F.fromPath('$.detail.eventDescription[0].latestDescription')}`,
        ];
        const health = (category: string) => ({ source: ['aws.health'], detailType: ['AWS Health Event'], detail: { eventTypeCategory: [category] } });
        if (props.health?.issues) {
            rules.push({
                id: 'HealthIssue',
                description: 'AWS Health issues (service events affecting this account)',
                severity: 'HIGH',
                title: 'AWS Health: a service issue affects this account',
                eventPattern: health('issue'),
                lines: healthLines,
                action: 'Check the AWS Health Dashboard for the affected resources and fail over or wait for recovery.',
            });
        }
        if (props.health?.scheduledChanges) {
            rules.push({
                id: 'HealthScheduledChange',
                description: 'AWS Health scheduled changes (maintenance, retirement, required upgrades)',
                severity: 'MEDIUM',
                title: 'AWS Health: scheduled change',
                eventPattern: health('scheduledChange'),
                lines: healthLines,
                action: 'Plan the change before the start time (e.g. stop/start a retiring instance, schedule the upgrade).',
            });
        }
        if (props.health?.accountNotifications) {
            rules.push({
                id: 'HealthAccountNotification',
                description: 'AWS Health account notifications',
                severity: 'LOW',
                title: 'AWS Health: account notification',
                eventPattern: health('accountNotification'),
                lines: healthLines,
                action: 'Read the notice in the AWS Health Dashboard and decide whether it needs work.',
            });
        }
        if (props.backupJobFailures) {
            rules.push({
                id: 'BackupJobFailure',
                description: 'AWS Backup backup, copy and restore jobs that failed, were aborted or expired',
                severity: 'HIGH',
                title: 'AWS Backup: a job did not complete',
                eventPattern: {
                    source: ['aws.backup'],
                    detailType: ['Backup Job State Change', 'Copy Job State Change', 'Restore Job State Change'],
                    detail: { state: ['FAILED', 'ABORTED', 'EXPIRED'] },
                },
                lines: [
                    `Job: ${F.detailType} -> ${F.fromPath('$.detail.state')}`,
                    `Resource: ${F.fromPath('$.detail.resourceArn')} (${F.fromPath('$.detail.resourceType')})`,
                    `Vault: ${F.fromPath('$.detail.backupVaultName')}`,
                    `Message: ${F.fromPath('$.detail.statusMessage')}`,
                ],
                action: 'Open the job in the AWS Backup console, fix the cause (permissions, resource state) and run an on-demand backup.',
            });
        }
        if (props.acmCertificateExpiration) {
            rules.push({
                id: 'AcmCertificateExpiration',
                description: 'ACM certificates approaching expiration',
                severity: 'MEDIUM',
                title: 'ACM: a certificate is approaching expiration',
                eventPattern: { source: ['aws.acm'], detailType: ['ACM Certificate Approaching Expiration'] },
                lines: [
                    `Certificate: ${F.fromPath('$.detail.CommonName')} (${F.fromPath('$.resources')})`,
                    `Days to expiry: ${F.fromPath('$.detail.DaysToExpiry')}`,
                ],
                action: 'Imported certificates must be re-imported; for ACM-issued ones check why managed renewal is not completing (DNS validation record, CAA).',
            });
        }
        if (props.ec2InstanceStates && props.ec2InstanceStates.length > 0) {
            rules.push({
                id: 'Ec2InstanceState',
                description: `EC2 instances entering ${props.ec2InstanceStates.join(', ')}`,
                severity: 'LOW',
                title: 'EC2: instance state changed',
                eventPattern: {
                    source: ['aws.ec2'],
                    detailType: ['EC2 Instance State-change Notification'],
                    detail: { state: props.ec2InstanceStates },
                },
                lines: [`Instance: ${F.fromPath('$.detail.instance-id')} -> ${F.fromPath('$.detail.state')}`],
                action: 'If nobody stopped it on purpose, check the instance status checks and the CloudTrail event that changed its state.',
            });
        }
        if (props.rdsEventCategories && props.rdsEventCategories.length > 0) {
            rules.push({
                id: 'RdsEvent',
                description: `RDS DB instance and cluster events: ${props.rdsEventCategories.join(', ')}`,
                severity: 'HIGH',
                title: 'RDS: database event',
                eventPattern: {
                    source: ['aws.rds'],
                    detailType: ['RDS DB Instance Event', 'RDS DB Cluster Event'],
                    detail: { EventCategories: props.rdsEventCategories },
                },
                lines: [
                    `Source: ${F.fromPath('$.detail.SourceIdentifier')} (${F.fromPath('$.detail.SourceType')})`,
                    `Category: ${F.fromPath('$.detail.EventCategories')} / Event ID: ${F.fromPath('$.detail.EventID')}`,
                    `Message: ${F.fromPath('$.detail.Message')}`,
                ],
                action: 'Look up the event ID in the RDS event documentation and check the database status and recent events in the console.',
            });
        }
        if (props.guardDutyMinSeverity !== undefined) {
            rules.push({
                id: 'GuardDutyFinding',
                description: `GuardDuty findings with severity >= ${props.guardDutyMinSeverity}`,
                severity: 'HIGH',
                title: 'GuardDuty: high severity finding',
                eventPattern: {
                    source: ['aws.guardduty'],
                    detailType: ['GuardDuty Finding'],
                    detail: { severity: events.Match.greaterThanOrEqual(props.guardDutyMinSeverity) },
                },
                lines: [
                    `Finding: ${F.fromPath('$.detail.title')}`,
                    `Type: ${F.fromPath('$.detail.type')} / Severity: ${F.fromPath('$.detail.severity')}`,
                    `Resource type: ${F.fromPath('$.detail.resource.resourceType')} / Finding ID: ${F.fromPath('$.detail.id')}`,
                ],
                action: 'Open the finding in the GuardDuty console and follow the remediation for its type; isolate the resource if it is compromised.',
            });
        }
        if (props.securityHubCritical) {
            rules.push({
                id: 'SecurityHubCritical',
                description: 'New, active Security Hub findings labelled CRITICAL',
                severity: 'CRITICAL',
                title: 'Security Hub: critical finding',
                eventPattern: {
                    source: ['aws.securityhub'],
                    detailType: ['Security Hub Findings - Imported'],
                    detail: {
                        findings: {
                            Severity: { Label: ['CRITICAL'] },
                            Workflow: { Status: ['NEW'] },
                            RecordState: ['ACTIVE'],
                        },
                    },
                },
                lines: [
                    `Finding: ${F.fromPath('$.detail.findings[0].Title')}`,
                    `Product: ${F.fromPath('$.detail.findings[0].ProductName')}`,
                    `Resource: ${F.fromPath('$.detail.findings[0].Resources[0].Id')}`,
                ],
                action: 'Open the finding in Security Hub, fix or suppress it, and set its workflow status so it is not notified again.',
            });
        }
        if (props.rootSignIn) {
            rules.push({
                id: 'RootSignIn',
                description: 'AWS console sign-ins by the root user',
                severity: 'CRITICAL',
                title: 'The root user signed in to the AWS console',
                eventPattern: {
                    source: ['aws.signin'],
                    detailType: ['AWS Console Sign In via CloudTrail'],
                    detail: { userIdentity: { type: ['Root'] } },
                },
                lines: [
                    `Result: ${F.fromPath('$.detail.responseElements.ConsoleLogin')} / MFA used: ${F.fromPath('$.detail.additionalEventData.MFAUsed')}`,
                    `Source IP: ${F.fromPath('$.detail.sourceIPAddress')}`,
                    `User agent: ${F.fromPath('$.detail.userAgent')}`,
                ],
                action: 'Confirm who signed in and why. If nobody expected it, reset the root password, check the MFA device and review CloudTrail.',
            });
        }
        return rules;
    }
}
