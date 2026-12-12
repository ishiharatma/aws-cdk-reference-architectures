#!/bin/bash
# Closed-network apt check for the apt mirror (Ubuntu on EC2 and Ubuntu on WSL).
#
# Usage (as root):
#   bash verify-apt.sh https://<bucket>.s3.<region>.amazonaws.com/ubuntu
#
# configure-internal-apt.sh must sit next to this script. The script
#   1. checks that the Ubuntu archive on the internet is NOT reachable,
#   2. checks that the mirror is reachable (S3 gateway endpoint),
#   3. points apt at the mirror (configure-internal-apt.sh),
#   4. runs apt-get update / full-upgrade / install,
# and prints a summary block. Detailed output goes to /var/log/apt-verify.log.

set -uo pipefail

REPO_URL="${1:?usage: $0 <repository-url>}"
REPO_URL="${REPO_URL%/}"
RELEASE="$(. /etc/os-release && echo "${VERSION_CODENAME}")"
HERE="$(cd "$(dirname "$0")" && pwd)"
LOG=/var/log/apt-verify.log
TEST_PACKAGE=jq
# Not in the filtered mirror: must have no install candidate.
ABSENT_PACKAGE=nginx
export DEBIAN_FRONTEND=noninteractive

: >"${LOG}"
declare -a SUMMARY=()
record() { SUMMARY+=("$(printf '%-24s %s' "$1" "$2")"); }
run() { echo "+ $*" >>"${LOG}"; "$@" >>"${LOG}" 2>&1; }

record host "$(hostname) ($(. /etc/os-release && echo "${PRETTY_NAME}"), kernel $(uname -r))"
if grep -qi microsoft /proc/sys/kernel/osrelease; then
  record environment "WSL$(grep -qi wsl2 /proc/sys/kernel/osrelease && echo 2)"
else
  record environment "EC2"
fi

# 1. Internet (expected: unreachable)
if curl -sS -m 10 -o /dev/null http://archive.ubuntu.com/ubuntu/ >>"${LOG}" 2>&1; then
  record internet "REACHABLE (archive.ubuntu.com)"
else
  record internet "unreachable (archive.ubuntu.com)"
fi

# 2. Mirror through the S3 gateway endpoint
code="$(curl -s -o /dev/null -w '%{http_code}' -m 10 "${REPO_URL}/dists/${RELEASE}/InRelease")"
record mirror-InRelease "HTTP ${code}"

# 3. apt sources
if run bash "${HERE}/configure-internal-apt.sh" "${REPO_URL}" "${RELEASE}"; then
  record configure "ok"
else
  record configure "FAILED (see ${LOG})"
fi

# 4. apt
if run apt-get update; then record apt-get-update "ok"; else record apt-get-update "FAILED"; fi
before="$(apt list --upgradable 2>/dev/null | grep -c upgradable || true)"
record upgradable-before "${before}"
if run apt-get -y -o Dpkg::Options::=--force-confold full-upgrade; then
  record full-upgrade "ok"
else
  record full-upgrade "FAILED"
fi
after="$(apt list --upgradable 2>/dev/null | grep -c upgradable || true)"
record upgradable-after "${after}"
local_only="$(apt list --installed 2>/dev/null | grep -c ',local\]' || true)"
record installed-not-in-mirror "${local_only}"
if run apt-get install -y --reinstall "${TEST_PACKAGE}"; then
  record "install ${TEST_PACKAGE}" "ok ($(dpkg-query -W -f='${Version}' "${TEST_PACKAGE}"))"
else
  record "install ${TEST_PACKAGE}" "FAILED"
fi
record "${TEST_PACKAGE} source" "$(apt-cache policy "${TEST_PACKAGE}" | awk '/https?:\/\//{print $2; exit}')"
candidate="$(apt-cache policy "${ABSENT_PACKAGE}" | awk '/Candidate:/{print $2}')"
record "${ABSENT_PACKAGE} candidate" "${candidate:-(none)}"

echo "===== apt mirror verification ====="
printf '%s\n' "${SUMMARY[@]}"
echo "detail: ${LOG}"
