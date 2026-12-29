#!/usr/bin/env bash
# Runs one rollback-trigger scenario against the canary stack and says whether it behaved as expected.
#
#   PROJECT=myproj ENV=dev ./scripts/rollback-scenario.sh <scenario>
#
# Scenarios (see README "Scenarios"; run baseline first):
#   baseline      deploy both stacks, healthy canary, saved triggers cleared (none)
#   deploy-time   broken canary + 240 s delay, triggers, monitoring 0      -> expect rollback
#   monitoring    broken canary, no delay, triggers, monitoring 15 min     -> expect rollback
#   missing-data  schedule stopped, no delay, triggers, monitoring 15 min  -> expect rollback (Heartbeat)
#   persisted     broken canary + delay, trigger option LEFT OUT           -> expect rollback (saved triggers)
#   control       broken canary + delay, --rollback-trigger-alarm-arns none -> expect NO rollback
#   status        show the stack's rollback configuration, alarm states and the canary's mode
#
# Optional environment variables:
#   DELAY (default 240)  MONITORING (default 15)  PROFILE (default ${PROJECT}-${ENV})
#   CDK (default "npx cdk")  ALARM_WAIT_SECONDS (default 600)
#
# Deploys to the account of the profile. It creates/updates only this pattern's two stacks.
set -euo pipefail

SCENARIO="${1:-}"
: "${PROJECT:?set PROJECT}"
: "${ENV:?set ENV}"
PROFILE="${PROFILE:-${PROJECT}-${ENV}}"
CDK="${CDK:-npx cdk}"
DELAY="${DELAY:-240}"
MONITORING="${MONITORING:-15}"
ALARM_WAIT_SECONDS="${ALARM_WAIT_SECONDS:-600}"
REVISION="r$(date +%Y%m%d%H%M%S)" # a new template on every run, so cdk deploy never skips the stack

MIN_CLI_VERSION="2.1146.0" # first aws-cdk CLI release with --rollback-trigger-alarm-arns
STACK_PREFIX="${PROJECT}-${ENV}-rollback-triggers"
ALARMS_STACK="${STACK_PREFIX}-alarms"
APP_STACK="${STACK_PREFIX}-canary-app"
CANARY_FUNCTION="${PROJECT}-${ENV}-rollback-canary"
CANARY_RULE="${CANARY_FUNCTION}-schedule"
ALARM_NAMES=("${CANARY_FUNCTION}-errors" "${CANARY_FUNCTION}-heartbeat")

COMMON_CONTEXT=(-c "project=${PROJECT}" -c "env=${ENV}" --profile "${PROFILE}")

aws_() { aws --profile "${PROFILE}" "$@"; }
log() { printf '\n=== %s\n' "$*"; }

check_cli_version() {
  local version
  version="$(${CDK} --version | awk '{print $1}')"
  if [ "$(printf '%s\n%s\n' "${MIN_CLI_VERSION}" "${version}" | sort -V | head -n1)" != "${MIN_CLI_VERSION}" ]; then
    echo "aws-cdk CLI ${version} has no --rollback-trigger-alarm-arns; ${MIN_CLI_VERSION} or later is needed." >&2
    exit 1
  fi
  echo "aws-cdk CLI ${version}"
}

# The option takes ONE ARN each time it is given. `--rollback-trigger-alarm-arns A B` keeps only A and drops B
# without a message (aws-cdk 2.1146.0 and 2.1152.0), so repeat the option for every alarm.
trigger_options() {
  local arn
  for arn in $(alarm_arns); do
    printf '%s %s ' --rollback-trigger-alarm-arns "${arn}"
  done
}

alarm_arns() {
  aws_ cloudformation describe-stacks --stack-name "${ALARMS_STACK}" \
    --query "Stacks[0].Outputs[?OutputKey=='RollbackTriggerAlarmArns'].OutputValue" --output text
}

# An alarm already in ALARM when the operation starts is not described by the CloudFormation docs,
# so every scenario starts from OK.
wait_alarms_ok() {
  local deadline=$(( $(date +%s) + ALARM_WAIT_SECONDS )) states
  while :; do
    states="$(aws_ cloudwatch describe-alarms --alarm-names "${ALARM_NAMES[@]}" \
      --query 'MetricAlarms[].[AlarmName,StateValue]' --output text)"
    if [ "$(grep -c $'\tOK$' <<<"${states}")" -eq "${#ALARM_NAMES[@]}" ]; then
      echo "both alarms are OK"
      return 0
    fi
    if [ "$(date +%s)" -ge "${deadline}" ]; then
      echo "alarms did not reach OK within ${ALARM_WAIT_SECONDS} s:" >&2
      echo "${states}" >&2
      exit 1
    fi
    sleep 15
  done
}

# deploy_app <failureMode> <deployDelaySeconds> [extra cdk deploy options...]; returns cdk's exit code
deploy_app() {
  local failure_mode="$1" delay="$2"
  shift 2
  set +e
  # Select the canary stack only: the trigger options apply to every selected stack.
  ${CDK} deploy '**/*CanaryApp' "${COMMON_CONTEXT[@]}" \
    -c "failureMode=${failure_mode}" -c "deployDelaySeconds=${delay}" -c "revision=${REVISION}" \
    --require-approval never "$@"
  local rc=$?
  set -e
  return "${rc}"
}

canary_mode() {
  aws_ lambda get-function-configuration --function-name "${CANARY_FUNCTION}" \
    --query 'Environment.Variables.FAILURE_MODE' --output text
}

rule_state() {
  aws_ events describe-rule --name "${CANARY_RULE}" --query State --output text
}

show_status() {
  log "rollback configuration saved on ${APP_STACK}"
  aws_ cloudformation describe-stacks --stack-name "${APP_STACK}" \
    --query 'Stacks[0].{Status:StackStatus,RollbackConfiguration:RollbackConfiguration}' --output json
  log "alarms"
  aws_ cloudwatch describe-alarms --alarm-names "${ALARM_NAMES[@]}" \
    --query 'MetricAlarms[].[AlarmName,StateValue,StateUpdatedTimestamp]' --output table
  log "canary"
  echo "FAILURE_MODE=$(canary_mode)  schedule=$(rule_state)"
}

show_rollback_events() {
  local since="$1"
  log "stack events since ${since} (rollback and failure only)"
  aws_ cloudformation describe-stack-events --stack-name "${APP_STACK}" --output text \
    --query "StackEvents[?Timestamp>='${since}' && (contains(ResourceStatus,'ROLLBACK') || contains(ResourceStatus,'FAILED'))].[Timestamp,LogicalResourceId,ResourceStatus,ResourceStatusReason]" \
    | sort
}

# expect_result <rollback|no-rollback> <cdk exit code> <failure mode that was deployed> <since>
expect_result() {
  local expected="$1" rc="$2" deployed="$3" since="$4" status mode result
  status="$(aws_ cloudformation describe-stacks --stack-name "${APP_STACK}" --query 'Stacks[0].StackStatus' --output text)"
  mode="$(canary_mode)"
  show_rollback_events "${since}"
  log "result"
  echo "cdk deploy exit code: ${rc}"
  echo "stack status:         ${status}"
  echo "saved triggers:       $(aws_ cloudformation describe-stacks --stack-name "${APP_STACK}" \
    --query 'length(Stacks[0].RollbackConfiguration.RollbackTriggers || `[]`)' --output text)"
  echo "canary FAILURE_MODE:  ${mode} (deployed: ${deployed})  schedule: $(rule_state)"
  if [ "${expected}" = rollback ]; then
    [ "${rc}" -ne 0 ] && [ "${status}" = UPDATE_ROLLBACK_COMPLETE ] && [ "${mode}" = none ] && result=PASS || result=FAIL
  else
    [ "${rc}" -eq 0 ] && [ "${status}" = UPDATE_COMPLETE ] && [ "${mode}" = "${deployed}" ] && result=PASS || result=FAIL
  fi
  echo "expected ${expected}: ${result}"
  [ "${result}" = PASS ]
}

run_broken() {
  # run_broken <expected> <failureMode> <delay> [cdk options...]
  local expected="$1" failure_mode="$2" delay="$3" since rc=0
  shift 3
  wait_alarms_ok
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  log "deploying ${APP_STACK}: failureMode=${failure_mode} deployDelaySeconds=${delay} revision=${REVISION} $*"
  deploy_app "${failure_mode}" "${delay}" "$@" || rc=$?
  expect_result "${expected}" "${rc}" "${failure_mode}" "${since}"
}

check_cli_version
case "${SCENARIO}" in
  baseline)
    log "deploying ${ALARMS_STACK} (never with trigger options: they apply to every selected stack)"
    ${CDK} deploy '**/*Alarms' "${COMMON_CONTEXT[@]}" --require-approval never
    log "deploying ${APP_STACK} with a healthy canary and no rollback triggers (also resets saved ones)"
    # `none` clears the triggers but not the saved monitoring time: without the 0, CloudFormation still waits
    # for the monitoring time of the previous deployment although it has nothing to watch.
    deploy_app none 0 --rollback-trigger-alarm-arns none --monitoring-time-minutes 0
    show_status
    ;;
  deploy-time)
    # shellcheck disable=SC2046 # one word per option and ARN
    run_broken rollback error "${DELAY}" $(trigger_options) --monitoring-time-minutes 0
    ;;
  monitoring)
    # shellcheck disable=SC2046
    run_broken rollback error 0 $(trigger_options) --monitoring-time-minutes "${MONITORING}"
    ;;
  missing-data)
    # shellcheck disable=SC2046
    run_broken rollback stop 0 $(trigger_options) --monitoring-time-minutes "${MONITORING}"
    ;;
  persisted)
    log "the trigger option is left out on purpose: CloudFormation keeps the triggers saved on the stack"
    run_broken rollback error "${DELAY}"
    ;;
  control)
    if run_broken no-rollback error "${DELAY}" --rollback-trigger-alarm-arns none --monitoring-time-minutes 0; then
      echo "The canary is now broken on purpose. Restore it with: $0 baseline"
    else
      exit 1
    fi
    ;;
  status)
    show_status
    ;;
  *)
    sed -n '2,20p' "$0"
    exit 2
    ;;
esac
