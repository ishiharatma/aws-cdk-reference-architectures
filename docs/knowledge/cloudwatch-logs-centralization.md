# CloudWatch Logs Centralization and Organization StackSets

Collected for `ssm-session-logs-multi-account` (December 2026) from the cited sources and from `cdk synth`. Not
deploy-verified yet.

## Two service-linked roles, in two accounts

- `AWSServiceRoleForObservabilityAdmin` in the management account. CloudWatch does **not** create it there when a
  delegated administrator creates the rule
  ([docs](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/using-service-linked-roles.html)).
- `AWSServiceRoleForObservabilityAdmin_LogsCentralization` (`logs-centralization.observabilityadmin.amazonaws.com`) in
  the destination account. Only the console creates it when trusted access is enabled
  ([docs](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CloudWatchLogs_Centralization.html)).

Both are shared with other CloudWatch features: use `RemovalPolicy.RETAIN` and a parameter to skip their creation.

## Rule behavior

- Only events that arrive after the rule was created are copied (same page). Create the rule before the log source.
- The filter strings are not shown in the API reference. Published examples use `OrganizationId = 'o-...'` for `Scope`
  and `LogGroupName LIKE '/aws/lambda%'` for `LogGroupSelectionCriteria`
  ([example](https://www.pulumi.com/registry/packages/aws/api-docs/observabilityadmin/centralizationrulefororganization/)).
- `EncryptedLogGroupStrategy: SKIP` together with a destination encryption configuration is reported to fail with a
  `ValidationException`, and automatically created destination log groups never expire
  ([field report](https://dev.to/aws-builders/archive-every-accounts-logs-to-s3-with-cloudwatch-logs-centralization-215)).

## StackSets: automatic deployment ignores the account filter

With `AccountFilterType: INTERSECTION` and automatic deployment, accounts that join the OU later still get the stack
([docs](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/stacksets-orgs-manage-auto-deployment.html)).
Turn automatic deployment off when the target is a list of accounts. The management account never gets a stack.

## CDK: synthesize a StackSet template from an inner `App`

A `Stack` in a second `cdk.App`, with `BootstraplessSynthesizer`, gives a template string for
`CfnStackSet.templateBody` without bootstrapping the member accounts. An `App` takes its output directory from
`CDK_OUTDIR`, which the CLI sets: without an explicit `outdir`, the inner app writes into the assembly of the real app.
Pass a temporary `outdir` and `autoSynth: false`. See `lib/render-member-template.ts` in the workspace.
