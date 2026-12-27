/**
 * cdk-nag v3 helpers.
 *
 * cdk-nag v3 removed `NagSuppressions` and moved to CDK's policy validation framework:
 * rules are acknowledged with `Validations.of(construct).acknowledge({ id, reason })`, and a
 * pack reports violations from `validateScope()` (or `policy-validation-report.json` on synth)
 * instead of emitting annotations.
 *
 * This module keeps the call sites of this repository readable during and after the migration:
 *
 * - {@link NagSuppressions} has the same shape as the v2 API, but every call becomes a v3
 *   acknowledgment. `appliesTo` findings become granular ids (`AwsSolutions-IAM5[Action::s3:*]`).
 *   An acknowledgment applies to the construct and all of its descendants, so `applyToChildren`
 *   is accepted for compatibility and has no extra effect.
 * - {@link nagFindings} runs a pack against a construct tree and returns the unacknowledged
 *   findings, for use in the compliance tests.
 *
 * Regular-expression `appliesTo` entries (v2 `{ regex: '/.../' }`) cannot be expressed as v3
 * acknowledgments, which match finding ids exactly. They are rejected with an error that names
 * the rule, so each one is replaced with the exact finding ids it was meant to cover.
 */
import { Stack, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks, NagPack } from 'cdk-nag';
import { IConstruct } from 'constructs';

/** One acknowledged rule, in the v2 suppression shape. */
export interface NagPackSuppression {
    /** Rule id, e.g. `AwsSolutions-IAM5`. */
    readonly id: string;
    /** Why the finding is accepted. */
    readonly reason: string;
    /** Exact finding ids (e.g. `Action::s3:*`) to acknowledge instead of the whole rule. */
    readonly appliesTo?: string[];
}

/** One unacknowledged finding. */
export interface NagFinding {
    /** Rule id, with the granular finding in brackets when the rule reports one. */
    readonly ruleName: string;
    /** `error` or `warning`. */
    readonly severity: string;
    /** Rule description (with the explanation when the pack is verbose). */
    readonly description: string;
    /** Construct paths of the resources that violate the rule. */
    readonly constructPaths: string[];
}

/** Acknowledge each suppression on the construct (and so on its descendants). */
function acknowledge(construct: IConstruct, suppressions: NagPackSuppression[]): void {
    for (const suppression of suppressions) {
        if (suppression.id === 'CdkNagValidationFailure') {
            throw new Error(
                'CdkNagValidationFailure does not exist in cdk-nag v3: a rule that cannot evaluate a token is reported under its own id (for example AwsSolutions-EC23). Acknowledge that rule id on the affected resource instead.',
            );
        }
        if (!suppression.reason || suppression.reason.length < 10) {
            throw new Error(`${suppression.id}: an acknowledgment needs a reason of at least 10 characters`);
        }
        if (!suppression.appliesTo || suppression.appliesTo.length === 0) {
            Validations.of(construct).acknowledge({ id: suppression.id, reason: suppression.reason });
            continue;
        }
        for (const finding of suppression.appliesTo) {
            if (typeof finding !== 'string') {
                throw new Error(
                    `${suppression.id}: regular-expression appliesTo is not supported by cdk-nag v3; list the exact finding ids instead`,
                );
            }
            Validations.of(construct).acknowledge({ id: `${suppression.id}[${finding}]`, reason: suppression.reason });
        }
    }
}

/** Find a construct by its v2-style path from the app root. */
function findByPath(root: IConstruct, path: string): IConstruct {
    const walk = (parts: string[]): IConstruct | undefined => {
        let current: IConstruct = root;
        for (const id of parts) {
            const child = current.node.tryFindChild(id);
            if (!child) return undefined;
            current = child;
        }
        return current;
    };
    const parts = path.split('/').filter((part) => part.length > 0);
    // v2 also matched "<construct>/Resource" when <construct> itself was the target (an L2 under a wrapper).
    const found = walk(parts) ?? (parts[parts.length - 1] === 'Resource' ? walk(parts.slice(0, -1)) : undefined);
    if (!found) {
        throw new Error(`Suppression path not found: ${path}`);
    }
    return found;
}

/**
 * v2-compatible suppression API implemented with v3 acknowledgments.
 */
export const NagSuppressions = {
    /** Acknowledge rules on a stack and everything in it. */
    addStackSuppressions(stack: Stack, suppressions: NagPackSuppression[], _applyToNestedStacks = false): void {
        acknowledge(stack, suppressions);
    },

    /** Acknowledge rules on one or more constructs and their descendants. */
    addResourceSuppressions(construct: IConstruct | IConstruct[], suppressions: NagPackSuppression[], _applyToChildren = false): void {
        for (const target of Array.isArray(construct) ? construct : [construct]) {
            acknowledge(target, suppressions);
        }
    },

    /**
     * Acknowledge rules on the constructs at the given paths (`/<stack>/<id>/...`, as in v2).
     * Throws when a path does not exist, so a renamed construct is noticed.
     */
    addResourceSuppressionsByPath(stack: Stack, path: string | string[], suppressions: NagPackSuppression[], _applyToChildren = false): void {
        for (const p of Array.isArray(path) ? path : [path]) {
            acknowledge(findByPath(stack.node.root, p), suppressions);
        }
    },
};

/**
 * Run a pack over a construct tree (an app, a stage or a stack) and return the findings that are
 * not acknowledged. Defaults to AwsSolutions with verbose descriptions.
 *
 * The tree is inspected as it is: constructs that are only added during synthesis (CDK Pipelines'
 * CodePipeline and CodeBuild projects, cross-Region reference readers, constructs added by aspects)
 * are seen only if `app.synth()` was called first. v2 ran as an aspect during synthesis and saw them.
 */
export function nagFindings(scope: IConstruct, pack: NagPack = new AwsSolutionsChecks(undefined, { verbose: true })): NagFinding[] {
    const report = pack.validateScope(scope);
    return report.violations.map((violation) => ({
        ruleName: violation.ruleName,
        severity: violation.severity ?? 'error',
        description: violation.description,
        constructPaths: violation.violatingResources.map((resource) => resource.constructPath ?? '<unknown>'),
    }));
}

/** Format findings for a readable test failure message. */
export function formatNagFindings(findings: NagFinding[]): string {
    return findings.map((f) => `${f.severity.toUpperCase()} ${f.ruleName}\n  ${f.constructPaths.join('\n  ')}`).join('\n');
}
