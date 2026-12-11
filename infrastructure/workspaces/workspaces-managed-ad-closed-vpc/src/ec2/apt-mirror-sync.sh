# apt mirror sync (EC2 user data body).
#
# The CDK construct prepends `export NAME=value` lines for:
#   REGION BUCKET PREFIX LOG_BUCKET SECRET_ID RELEASE ARCHITECTURES COMPONENTS
#   UPSTREAM_URL SECURITY_UPSTREAM_URL FILTER MAX_RUNTIME_MINUTES
#
# Flow: install aptly -> load (or create once) the signing key from Secrets Manager ->
# mirror <release>, <release>-updates, <release>-security with the package filter ->
# merge the snapshots (latest version wins) -> publish to S3 as one distribution ->
# upload the log -> shut down (the instance terminates on shutdown).
#
# The aptly database lives on the instance only. Every run rebuilds the filtered mirror from
# scratch; files already in the S3 pool with the same checksum are not uploaded again.

set -euo pipefail
export HOME=/root
export DEBIAN_FRONTEND=noninteractive
export PATH="/snap/bin:${PATH}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG=/var/log/apt-mirror-sync.log
exec >>"${LOG}" 2>&1

# Watchdog: never keep the instance longer than MAX_RUNTIME_MINUTES.
shutdown -h "+${MAX_RUNTIME_MINUTES}" "apt mirror sync watchdog" || true

finish() {
  local status=$?
  local result=SUCCEEDED
  if [ "${status}" -ne 0 ]; then
    result=FAILED
  fi
  echo "[$(date -u +%FT%TZ)] finished: ${result} (exit ${status})"
  if command -v aws >/dev/null 2>&1; then
    aws s3 cp "${LOG}" "s3://${LOG_BUCKET}/sync-logs/${STAMP}-${result}.log" \
      --region "${REGION}" --only-show-errors || true
  fi
  shutdown -h now
}
trap finish EXIT

log() { echo "[$(date -u +%FT%TZ)] $*"; }

# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------
log "installing aptly, gnupg and the AWS CLI"
apt-get update -q
apt-get install -y -q aptly gnupg ubuntu-keyring
snap install aws-cli --classic

APTLY_CONF=/etc/aptly.conf
ARCH_JSON="\"${ARCHITECTURES//,/\",\"}\""
cat >"${APTLY_CONF}" <<EOF
{
  "rootDir": "/var/lib/aptly",
  "downloadConcurrency": 8,
  "architectures": [${ARCH_JSON}],
  "gpgProvider": "gpg",
  "S3PublishEndpoints": {
    "repo": {
      "region": "${REGION}",
      "bucket": "${BUCKET}",
      "acl": "none"
    }
  }
}
EOF
ap() { aptly -config="${APTLY_CONF}" "$@"; }

# ---------------------------------------------------------------------------
# Signing key: created on the first run, then reused from Secrets Manager.
# (No xtrace in this script, so the key never reaches the log.)
# ---------------------------------------------------------------------------
log "loading the repository signing key"
KEY_MATERIAL="$(aws secretsmanager get-secret-value --secret-id "${SECRET_ID}" \
  --query SecretString --output text --region "${REGION}")"
if [[ "${KEY_MATERIAL}" == "-----BEGIN PGP PRIVATE KEY BLOCK-----"* ]]; then
  printf '%s\n' "${KEY_MATERIAL}" | gpg --batch --import
else
  log "no signing key yet: generating one"
  gpg --batch --pinentry-mode loopback --passphrase '' \
    --quick-gen-key "Internal APT mirror <apt-mirror@invalid>" rsa4096 sign never
  umask 077
  gpg --batch --pinentry-mode loopback --passphrase '' --armor --export-secret-keys \
    >/root/signing-key.asc
  aws secretsmanager put-secret-value --secret-id "${SECRET_ID}" \
    --secret-string file:///root/signing-key.asc --region "${REGION}" >/dev/null
  shred -u /root/signing-key.asc
fi
unset KEY_MATERIAL
FPR="$(gpg --batch --with-colons --list-secret-keys | awk -F: '/^fpr:/ { print $10; exit }')"
log "signing key fingerprint: ${FPR}"
gpg --batch --export "${FPR}" >/root/internal-repo.gpg
gpg --batch --armor --export "${FPR}" >/root/internal-repo.asc

# ---------------------------------------------------------------------------
# Mirror -> snapshot -> merge -> publish
# ---------------------------------------------------------------------------
KEYRING=/usr/share/keyrings/ubuntu-archive-keyring.gpg
IFS=',' read -r -a COMPONENT_LIST <<<"${COMPONENTS}"
SNAPSHOTS=()
for POCKET in "${RELEASE}" "${RELEASE}-updates" "${RELEASE}-security"; do
  URL="${UPSTREAM_URL}"
  if [[ "${POCKET}" == *-security ]]; then
    URL="${SECURITY_UPSTREAM_URL}"
  fi
  log "mirroring ${POCKET} from ${URL}"
  ap mirror create -keyring="${KEYRING}" -architectures="${ARCHITECTURES}" \
    -filter="${FILTER}" -filter-with-deps \
    "${POCKET}" "${URL}" "${POCKET}" "${COMPONENT_LIST[@]}"
  ap mirror update -keyring="${KEYRING}" "${POCKET}"
  ap snapshot create "${POCKET}-${STAMP}" from mirror "${POCKET}"
  SNAPSHOTS+=("${POCKET}-${STAMP}")
done

log "merging ${SNAPSHOTS[*]}"
ap snapshot merge -latest "${RELEASE}-merged-${STAMP}" "${SNAPSHOTS[@]}"

log "publishing to s3://${BUCKET}/${PREFIX}"
ap publish snapshot -batch -gpg-key="${FPR}" \
  -distribution="${RELEASE}" -component=main -architectures="${ARCHITECTURES}" \
  -origin="internal-mirror" -label="internal-mirror" \
  -skip-contents -skip-bz2 \
  "${RELEASE}-merged-${STAMP}" "s3:repo:${PREFIX}"

aws s3 cp /root/internal-repo.gpg "s3://${BUCKET}/${PREFIX}/internal-repo.gpg" \
  --region "${REGION}" --only-show-errors
aws s3 cp /root/internal-repo.asc "s3://${BUCKET}/${PREFIX}/internal-repo.asc" \
  --region "${REGION}" --only-show-errors
printf 'synced_at=%s\nrelease=%s\nfingerprint=%s\npackages=%s\n' \
  "${STAMP}" "${RELEASE}" "${FPR}" \
  "$(ap snapshot show "${RELEASE}-merged-${STAMP}" | awk -F': ' '/^Number of packages/ { print $2 }')" \
  >/root/last-sync.txt
aws s3 cp /root/last-sync.txt "s3://${BUCKET}/${PREFIX}/last-sync.txt" \
  --region "${REGION}" --only-show-errors

log "done"
