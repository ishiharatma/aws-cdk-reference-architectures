import { Template } from 'aws-cdk-lib/assertions';
import { normalizeAssetHashes } from '@common/test-helpers/normalize-asset-hashes';
import { SessionLogsParams } from 'lib/types';
import { buildStage, memberTemplate } from 'test/helpers/stage';
import { cloudWatchLogsOnlyParams, s3OnlyParams, testParams } from 'test/parameters';

const countResources = (template: Template): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const { Type } of Object.values<{ Type: string }>(template.toJSON().Resources ?? {})) {
    counts[Type] = (counts[Type] ?? 0) + 1;
  }
  return counts;
};

/** Detects unintended changes in the templates. Property assertions live in test/unit/. */
describe.each<[string, SessionLogsParams]>([
  ['both', testParams],
  ['S3 only', s3OnlyParams],
  ['CloudWatch Logs only', cloudWatchLogsOnlyParams],
])('Snapshot (%s)', (_name, params) => {
  const stage = buildStage(params);
  const templates: Record<string, Template> = {
    logArchive: Template.fromStack(stage.logArchiveStack),
    distribution: Template.fromStack(stage.distributionStack),
    memberAccount: memberTemplate(stage),
  };
  if (stage.organizationSetupStack) {
    templates.organizationSetup = Template.fromStack(stage.organizationSetupStack);
  }

  test.each(Object.keys(templates))('%s: complete template', (name) => {
    expect(normalizeAssetHashes(templates[name].toJSON())).toMatchSnapshot();
  });

  test.each(Object.keys(templates))('%s: resource types and counts', (name) => {
    expect(countResources(templates[name])).toMatchSnapshot();
  });
});
