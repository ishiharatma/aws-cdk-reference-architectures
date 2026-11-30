#!/usr/bin/env bash
# Calls the IAM-authorized jobs API with SigV4 (curl --aws-sigv4) using an AWS CLI profile.
#
# Usage:
#   scripts/test-api.sh submit '<plan command>' '<apply command>' [idempotency-key]
#   scripts/test-api.sh get <jobId>
#   scripts/test-api.sh wait <jobId> <STATUS> [timeout-seconds]
#   scripts/test-api.sh decide <jobId> approve|reject [comment]
#   scripts/test-api.sh microvm <jobId>          # MicroVM state as Lambda MicroVMs reports it
#
# Environment:
#   PROJECT, ENV   select the stack and the profile "${PROJECT}-${ENV}" (default drillexercises / dev)
#   AWS_PROFILE    overrides the profile
#
# The API refuses a decision from the principal that submitted the job (separation of duties).
# Use a different profile for "decide", or see README "Operational check".
set -euo pipefail

PROJECT="${PROJECT:-drillexercises}"
ENV="${ENV:-dev}"
PROFILE="${AWS_PROFILE:-${PROJECT}-${ENV}}"
STACK="${PROJECT}-${ENV}-lambda-durable-functions-microvms"

aws_cmd() { aws --profile "$PROFILE" "$@"; }

output() {
  aws_cmd cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

API_URL="$(output ApiUrl)"
API_URL="${API_URL%/}"
REGION="$(aws_cmd configure get region || echo ap-northeast-1)"

# Exported credentials, so curl can sign the request.
eval "$(aws_cmd configure export-credentials --format env)"

call() {
  local method="$1" path="$2" body="${3:-}"
  shift 3 || true
  local args=(-sS -X "$method" "${API_URL}${path}"
    --aws-sigv4 "aws:amz:${REGION}:execute-api"
    --user "${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}"
    -w '\nHTTP %{http_code}\n')
  [[ -n "${AWS_SESSION_TOKEN:-}" ]] && args+=(-H "x-amz-security-token: ${AWS_SESSION_TOKEN}")
  [[ -n "$body" ]] && args+=(-H 'content-type: application/json' --data "$body")
  curl "${args[@]}" "$@"
}

status_of() {
  call GET "/jobs/$1" "" | head -n 1 | jq -r '.status // empty'
}

case "${1:-}" in
  submit)
    body="$(jq -nc --arg p "$2" --arg a "$3" '{planCommand: $p, applyCommand: $a}')"
    if [[ -n "${4:-}" ]]; then
      call POST /jobs "$body" -H "Idempotency-Key: $4"
    else
      call POST /jobs "$body"
    fi
    ;;
  get)
    call GET "/jobs/$2" ""
    ;;
  wait)
    deadline=$(( $(date +%s) + ${4:-600} ))
    while :; do
      s="$(status_of "$2")"
      echo "$(date +%T) ${s:-<none>}"
      [[ "$s" == "$3" ]] && break
      case "$s" in COMPLETED|REJECTED|EXPIRED|FAILED) [[ "$s" != "$3" ]] && exit 1 ;; esac
      (( $(date +%s) > deadline )) && { echo "timed out waiting for $3" >&2; exit 1; }
      sleep 5
    done
    ;;
  decide)
    approved=false
    [[ "$3" == approve ]] && approved=true
    call POST "/jobs/$2/decision" "$(jq -nc --argjson a "$approved" --arg c "${4:-}" '{approved: $a} + (if $c == "" then {} else {comment: $c} end)')"
    ;;
  microvm)
    id="$(call GET "/jobs/$2" "" | head -n 1 | jq -r '.microvmId')"
    aws_cmd lambda-microvms get-microvm --microvm-identifier "$id" \
      --query '{id: microvmId, state: state, stateReason: stateReason}'
    ;;
  *)
    sed -n '2,15p' "$0"
    exit 1
    ;;
esac
