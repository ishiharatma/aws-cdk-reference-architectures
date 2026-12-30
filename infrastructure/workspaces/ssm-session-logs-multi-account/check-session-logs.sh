#!/bin/bash
#
# Shows whether session logs arrive in the Log Archive account: the newest objects in the bucket for one
# source account, the health of the centralization rule and the newest streams of the central log group.
# Read-only. Run it after ending a Session Manager session in a member account.
#
# Usage:
#   ./check-session-logs.sh --project example --env dev --profile <log-archive-profile> --source-account 333333333333

set -euo pipefail

PROJECT=""
ENVIRONMENT=""
PROFILE=""
SOURCE_ACCOUNT=""
REGION="ap-northeast-1"
SOURCE_REGION=""
LOG_GROUP="/ssm/session-logs"
CHECK_S3=true
CHECK_LOGS=true
FAILED=0

usage() {
    cat <<EOF
Usage: $0 --project PROJECT --env ENV --profile PROFILE --source-account ID [OPTIONS]

    --profile PROFILE       AWS CLI profile of the Log Archive account
    --source-account ID     Member account in which the session ran
    --region REGION         Home Region of the deployment (default: ap-northeast-1)
    --source-region REGION  Region in which the session ran (default: same as --region)
    --log-group NAME        Central log group (default: /ssm/session-logs)
    --s3-only               Skip the CloudWatch Logs checks
    --logs-only             Skip the S3 check
EOF
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --s3-only) CHECK_LOGS=false; shift; continue ;;
            --logs-only) CHECK_S3=false; shift; continue ;;
            -h | --help) usage; exit 0 ;;
        esac
        [[ $# -ge 2 ]] || { echo "Missing value for $1" >&2; exit 2; }
        case "$1" in
            --project) PROJECT="$2" ;;
            --env) ENVIRONMENT="$2" ;;
            --profile) PROFILE="$2" ;;
            --source-account) SOURCE_ACCOUNT="$2" ;;
            --region) REGION="$2" ;;
            --source-region) SOURCE_REGION="$2" ;;
            --log-group) LOG_GROUP="$2" ;;
            *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
        esac
        shift 2
    done
    if [[ -z "$PROJECT" || -z "$ENVIRONMENT" || -z "$PROFILE" || ! "$SOURCE_ACCOUNT" =~ ^[0-9]{12}$ ]]; then
        usage >&2
        exit 2
    fi
    SOURCE_REGION="${SOURCE_REGION:-$REGION}"
}

aws_cmd() {
    aws --profile "$PROFILE" --region "$REGION" "$@"
}

ok() { echo "  OK    $1"; }
ng() { echo "  NG    $1"; FAILED=1; }

check_s3() {
    local bucket prefix keys
    bucket=$(printf '%s-%s-ssm-session-logs-%s' "$PROJECT" "$ENVIRONMENT" "$ARCHIVE_ACCOUNT" | tr '[:upper:]' '[:lower:]')
    prefix="${SOURCE_ACCOUNT}/${SOURCE_REGION}/"
    echo "S3: s3://${bucket}/${prefix}"
    keys=$(aws_cmd s3api list-objects-v2 --bucket "$bucket" --prefix "$prefix" \
        --query 'reverse(sort_by(Contents || `[]`, &LastModified))[:5].[LastModified,Key]' --output text)
    if [[ -z "$keys" || "$keys" == "None" ]]; then
        ng "no session log under this prefix"
    else
        ok "newest objects:"
        echo "$keys"
    fi
}

check_logs() {
    local rule="${PROJECT}-${ENVIRONMENT}-ssm-session-logs" health reason streams
    echo "Centralization rule: ${rule}"
    read -r health reason < <(aws_cmd observabilityadmin get-centralization-rule-for-organization \
        --rule-identifier "$rule" --query '[RuleHealth,FailureReason]' --output text) || true
    if [[ "${health:-}" == "Healthy" ]]; then
        ok "Healthy"
    else
        ng "health: ${health:-unknown}, reason: ${reason:-unknown}"
    fi

    echo "Central log group: ${LOG_GROUP} (all accounts)"
    streams=$(aws_cmd logs describe-log-streams --log-group-name "$LOG_GROUP" --order-by LastEventTime \
        --descending --max-items 5 --query 'logStreams[].logStreamName' --output text)
    if [[ -z "$streams" || "$streams" == "None" ]]; then
        ng "no log stream"
    else
        ok "newest streams:"
        tr '\t' '\n' <<<"$streams"
    fi
}

main() {
    parse_args "$@"
    command -v aws >/dev/null || { echo "aws CLI is required" >&2; exit 2; }
    ARCHIVE_ACCOUNT=$(aws_cmd sts get-caller-identity --query Account --output text)
    if [[ "$CHECK_S3" == true ]]; then check_s3; fi
    if [[ "$CHECK_LOGS" == true ]]; then check_logs; fi
    exit "$FAILED"
}

main "$@"
