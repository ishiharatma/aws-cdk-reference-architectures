# Sample batch called by the SSM document: download the object, count its lines and upload a result file.
# Replace the body with the real batch. The document's allowedPattern restricts the arguments to
# characters that cannot break out of the single quotes they are passed in.
# The body is a subshell, so the EXIT trap runs while the local variables still exist. With `{ ... }` the trap
# runs after the function has returned, `set -u` fails on the unbound variable and a finished batch exits with 1.
process_object() (
  local bucket="$1" key="$2" output_prefix="$3"
  local work_dir
  work_dir="$(mktemp -d)"
  trap 'rm -rf "$work_dir"' EXIT

  aws s3 cp "s3://${bucket}/${key}" "${work_dir}/input" --only-show-errors
  local lines
  lines="$(wc -l < "${work_dir}/input")"
  printf '{"source":"%s","lines":%s,"processedAt":"%s"}\n' "$key" "$lines" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${work_dir}/result.json"
  aws s3 cp "${work_dir}/result.json" "s3://${bucket}/${output_prefix}$(basename "$key").result.json" --only-show-errors
  echo "processed ${key}: ${lines} lines"
)
