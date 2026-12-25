# Systems Manager Run Command from Step Functions

Found while deploy-verifying `s3-event-stepfunctions-batch` (ap-northeast-1, December 2026). None of these are visible
to `tsc`, unit tests, snapshots, cdk-nag or `cdk synth`.

## `allowedPattern` is RE2: repeat counts above 1000 are rejected

Creating a document with `^[...]{1,1024}$` fails with `InvalidRequest: allowedPattern is not a valid regex: error
parsing regexp: invalid repeat count: {1,1024}`. The pattern is valid in JavaScript, so a `RegExp` unit test passes.
Use `+`, or a count of at most 1000.

## `SendCommand` `TimeoutSeconds` does not limit the run time

It limits the wait until the agent starts the command. A 42-second command sent with `--timeout-seconds 30` ended as
`Success`; with `executionTimeout=["30"]` it ended as `TimedOut` / `ExecutionTimedOut` with exit code 137. In a custom
document, set `timeoutSeconds` in the inputs of the `aws:runShellScript` step (3600 when omitted).

## The comment is limited to 100 characters

`SendCommand` fails with `ValidationException ... at 'comment' ... length less than or equal to 100`. Do not put object
keys or other unbounded input into it.

## A stopped instance is rejected at once

`SendCommand` to a stopped instance returns `InvalidInstanceId` (`Ssm.InvalidInstanceIdException` in Step Functions)
instead of waiting for the delivery timeout. After starting the instance, `aws stepfunctions redrive-execution`
continued the failed execution with the same input.

## `trap ... EXIT` with a `local` variable fails after the function has returned

With `set -u`, a function that sets `trap 'rm -rf "$work_dir"' EXIT` on a `local work_dir` does its work and then exits
with 1 (`work_dir: unbound variable`): the trap runs when the shell exits, after the variable is gone. Write the body as
a subshell, `name() ( ... )`. Run such scripts in a test with a stubbed `aws` function and check the exit status.
