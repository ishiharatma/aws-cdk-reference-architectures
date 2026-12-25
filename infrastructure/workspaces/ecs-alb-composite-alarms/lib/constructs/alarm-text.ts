/**
 * Naming and description helpers shared by every alarm in this pattern.
 *
 * Without an explicit name CloudFormation names an alarm `<stack>-<logicalId>-<random>`, which tells
 * the person reading the e-mail subject nothing about the environment or the failure.
 */

/** Maximum length of a CloudWatch alarm description. */
const MAX_DESCRIPTION_LENGTH = 1024;

/**
 * Build an alarm name of the form `<prefix>-<target>-<event>` in lower kebab case.
 * @param prefix e.g. `myproject-dev`
 * @param parts target and event, e.g. `'alb', 'web', 'service-down'`
 */
export function alarmName(prefix: string, ...parts: string[]): string {
    return [prefix, ...parts]
        .join('-')
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-|-$/g, '');
}

/** What an alarm description says. */
export interface AlarmTextProps {
    /** What happened, in one sentence */
    readonly summary: string;
    /** The exact condition (metric, threshold, duration) */
    readonly condition: string;
    /** What the responder checks first */
    readonly firstResponse?: string;
    /** Runbook URL */
    readonly runbookUrl?: string;
    /** Set for inputs of composite alarms, which notify nobody themselves */
    readonly internalOnly?: boolean;
}

/**
 * Build an alarm description that the person receiving the notification can act on.
 * Inputs of composite alarms say so, so nobody wonders why they never notify.
 */
export function alarmDescription(props: AlarmTextProps): string {
    if (!props.summary.trim() || !props.condition.trim()) {
        throw new Error('alarmDescription: summary and condition must not be empty');
    }
    const lines = [`What: ${props.summary}`, `Condition: ${props.condition}`];
    if (props.internalOnly) {
        lines.push('Notification: none (input of a composite alarm)');
    } else if (props.firstResponse) {
        lines.push(`First response: ${props.firstResponse}`);
    }
    if (props.runbookUrl && !props.internalOnly) {
        lines.push(`Runbook: ${props.runbookUrl}`);
    }
    const description = lines.join('\n');
    if (Array.from(description).length > MAX_DESCRIPTION_LENGTH) {
        throw new Error(`Alarm description must be ${MAX_DESCRIPTION_LENGTH} characters or fewer`);
    }
    return description;
}
