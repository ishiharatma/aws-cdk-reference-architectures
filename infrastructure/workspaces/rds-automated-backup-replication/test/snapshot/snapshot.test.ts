/* eslint-disable @typescript-eslint/no-explicit-any */
import { Template } from 'aws-cdk-lib/assertions';
import { buildStage } from '../helpers/build-stage';

/**
 * AWS CDK Snapshot Test Suite
 *
 * Detects unintended changes in the CloudFormation templates and in the number of resources.
 * Detailed configuration value verification is done with unit tests (test/unit/).
 */
function resourceCounts(template: Template): Record<string, number> {
    const counts: Record<string, number> = {};
    Object.values(template.toJSON().Resources || {}).forEach((resource: any) => {
        counts[resource.Type] = (counts[resource.Type] || 0) + 1;
    });
    return counts;
}

/** Drops the Lambda asset hash, which changes with the asset bundle and not with the design. */
function stableTemplate(template: Template): unknown {
    return JSON.parse(JSON.stringify(template.toJSON()).replace(/[0-9a-f]{64}\.zip/g, 'ASSET.zip'));
}

describe('RdsAutomatedBackupReplication Snapshot', () => {
    const { drKeyStack, primaryStack } = buildStage();

    test.each([
        ['DrKey', Template.fromStack(drKeyStack)],
        ['Primary', Template.fromStack(primaryStack)],
    ])('%s stack template and resource counts', (_name, template) => {
        expect(stableTemplate(template)).toMatchSnapshot();
        expect(resourceCounts(template)).toMatchSnapshot();
    });
});
