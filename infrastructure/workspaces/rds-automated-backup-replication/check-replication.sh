#!/bin/bash

#######################################
# check-replication.sh
#
# Operational check for the RDS automated backup replication pattern. A clean `cdk deploy` only proves the
# replication was requested; this script shows whether the DR Region really holds a restorable copy, how far
# it is behind the source, and what the scheduled check last published.
#
# Requires: aws CLI, jq, GNU date.
#
# Usage:
#   ./check-replication.sh --project PROJECT --env ENV [--profile PROFILE] [--region REGION] [--dr-region REGION]
#######################################

set -euo pipefail

PROJECT="" ENVIRONMENT="" PROFILE="" REGION="ap-northeast-1" DR_REGION="ap-northeast-3"
fail_count=0

ok() { echo -e "\033[0;32mOK    $1\033[0m"; }
ng() { echo -e "\033[0;31mNG    $1\033[0m"; fail_count=$((fail_count + 1)); }

usage() {
    sed -n '/^# Usage:/,/^####/p' "$0" | sed '$d; s/^# \{0,1\}//'
    exit 1
}

while [[ $# -gt 0 ]]; do
    case $1 in
        -p|--project) PROJECT="${2:-}"; shift 2 ;;
        -e|--env) ENVIRONMENT="${2:-}"; shift 2 ;;
        --profile) PROFILE="${2:-}"; shift 2 ;;
        --region) REGION="${2:-}"; shift 2 ;;
        --dr-region) DR_REGION="${2:-}"; shift 2 ;;
        *) usage ;;
    esac
done
if [[ -z "$PROJECT" || -z "$ENVIRONMENT" ]]; then usage; fi
PROFILE="${PROFILE:-${PROJECT}-${ENVIRONMENT}}"
for cmd in aws jq; do
    command -v "$cmd" > /dev/null || { echo "Error: ${cmd} is not installed"; exit 1; }
done

aws_cmd() { aws --profile "$PROFILE" --output json "$@"; }

STACK="${PROJECT}-${ENVIRONMENT}-rds-backup-replication-primary"
DB_ID=$(aws_cmd cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
    | jq -r '.Stacks[0].Outputs[] | select(.OutputKey == "DbInstanceIdentifier").OutputValue')

echo "== Source: ${DB_ID} (${REGION}) =="
source_json=$(aws_cmd rds describe-db-instances --region "$REGION" --db-instance-identifier "$DB_ID" | jq '.DBInstances[0]')
source_latest=$(jq -r '.LatestRestorableTime // empty' <<< "$source_json")
echo "status: $(jq -r .DBInstanceStatus <<< "$source_json"), latest restorable time: ${source_latest:-none}"
backup_arn=$(jq -r --arg r "$DR_REGION" \
    '[.DBInstanceAutomatedBackupsReplications[]?.DBInstanceAutomatedBackupsArn | select(split(":")[3] == $r)][0] // empty' <<< "$source_json")
if [[ -z "$backup_arn" ]]; then
    ng "no replication to ${DR_REGION} is registered on the source"
    exit 1
fi
ok "replication to ${DR_REGION} is registered"

echo "== DR copy (${DR_REGION}) =="
backup_json=$(aws_cmd rds describe-db-instance-automated-backups --region "$DR_REGION" \
    --db-instance-automated-backups-arn "$backup_arn" | jq '.DBInstanceAutomatedBackups[0]')
status=$(jq -r .Status <<< "$backup_json")
dr_latest=$(jq -r '.RestoreWindow.LatestTime // empty' <<< "$backup_json")
if [[ "$status" == "replicating" ]]; then ok "status: replicating"; else ng "status: ${status} (pending is normal for the first minutes)"; fi
if [[ -n "$dr_latest" && -n "$source_latest" ]]; then
    ok "restore window: $(jq -r .RestoreWindow.EarliestTime <<< "$backup_json") - ${dr_latest}"
    echo "behind the source: $(( ($(date -d "$source_latest" +%s) - $(date -d "$dr_latest" +%s)) / 60 )) min," \
        "behind now (RPO if the primary Region were lost now): $(( ($(date +%s) - $(date -d "$dr_latest" +%s)) / 60 )) min"
else
    ng "the DR copy has no restore window yet"
fi

echo "== Alarms =="
while IFS=$'\t' read -r name state; do
    if [[ "$state" == "ALARM" ]]; then ng "$name: $state"; else ok "$name: $state"; fi
done < <(aws_cmd cloudwatch describe-alarms --region "$REGION" --alarm-name-prefix "${PROJECT}-${ENVIRONMENT}-rds-backup-replication-" \
    | jq -r '.MetricAlarms[] | [.AlarmName, .StateValue] | @tsv')

if [[ $fail_count -eq 0 ]]; then echo "All checks passed"; else echo "${fail_count} check(s) failed"; exit 1; fi
