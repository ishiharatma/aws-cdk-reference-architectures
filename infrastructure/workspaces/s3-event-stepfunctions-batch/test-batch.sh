#!/bin/bash

#######################################
# test-batch.sh
#
# End-to-end check of the S3 -> EventBridge -> Step Functions -> Run Command path: uploads a CSV under the
# inbound prefix, waits for the execution it starts, and compares the result file with the input. A clean
# `cdk deploy` does not show whether the batch succeeds on the server.
#
# Requires: aws CLI, jq.
#
# Usage:
#   ./test-batch.sh --project PROJECT --env ENV [--profile PROFILE] [--region REGION]
#######################################

set -euo pipefail

PROJECT="" ENVIRONMENT="" PROFILE="" REGION="ap-northeast-1"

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
        *) usage ;;
    esac
done
if [[ -z "$PROJECT" || -z "$ENVIRONMENT" ]]; then usage; fi
PROFILE="${PROFILE:-${PROJECT}-${ENVIRONMENT}}"
for cmd in aws jq; do
    command -v "$cmd" > /dev/null || { echo "Error: ${cmd} is not installed"; exit 1; }
done

aws_cmd() { aws --profile "$PROFILE" --region "$REGION" "$@"; }

outputs=$(aws_cmd cloudformation describe-stacks --stack-name "${PROJECT}-${ENVIRONMENT}-s3-event-stepfunctions-batch" \
    --query 'Stacks[0].Outputs' --output json)
output() { jq -r --arg k "$1" '.[] | select(.OutputKey == $k).OutputValue' <<< "$outputs"; }
BUCKET=$(output DataBucketName)
STATE_MACHINE=$(output StateMachineArn)
NAME="test-$(date +%s).csv"
KEY="$(output InboundPrefix)${NAME}"

echo "Uploading ${KEY}"
printf 'id,amount\n1,100\n2,200\n' | aws_cmd s3 cp - "s3://${BUCKET}/${KEY}" --only-show-errors

execution=""
for _ in $(seq 1 12); do
    sleep 5
    for arn in $(aws_cmd stepfunctions list-executions --state-machine-arn "$STATE_MACHINE" --max-results 10 --query 'executions[].executionArn' --output text); do
        if [[ "$(aws_cmd stepfunctions describe-execution --execution-arn "$arn" --query input --output text | jq -r .key)" == "$KEY" ]]; then
            execution="$arn"
            break 2
        fi
    done
done
if [[ -z "$execution" ]]; then
    echo "NG    no execution started within 60 seconds: check the rule and its dead-letter queue"
    exit 1
fi
echo "OK    execution started"

status="RUNNING"
for _ in $(seq 1 36); do
    status=$(aws_cmd stepfunctions describe-execution --execution-arn "$execution" --query status --output text)
    [[ "$status" != "RUNNING" ]] && break
    sleep 5
done
if [[ "$status" != "SUCCEEDED" ]]; then
    echo "NG    execution status: ${status}"
    aws_cmd stepfunctions describe-execution --execution-arn "$execution" --query '[error,cause]' --output text
    exit 1
fi
echo "OK    execution succeeded"

lines=$(aws_cmd s3 cp "s3://${BUCKET}/processed/${NAME}.result.json" - | jq -r .lines)
if [[ "$lines" != "3" ]]; then
    echo "NG    the result reports ${lines} lines, expected 3"
    exit 1
fi
echo "OK    the result file reports 3 lines"
