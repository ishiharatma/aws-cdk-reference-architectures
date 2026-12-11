#!/bin/bash
# Point apt on Ubuntu (WSL) at the internal mirror published by the apt mirror stack.
#
# Usage (inside WSL, as a user with sudo):
#   sudo bash configure-internal-apt.sh https://<bucket>.s3.ap-northeast-1.amazonaws.com/ubuntu [release]
#
# - Downloads the repository public key and pins it with Signed-By.
# - Disables the default Ubuntu sources (they are unreachable from the closed VPC).
# - Turns off translation downloads and Ubuntu Pro / motd news lookups that would time out.
# Re-running the script is safe.

set -euo pipefail

REPO_URL="${1:?usage: $0 <repository-url> [release]}"
REPO_URL="${REPO_URL%/}"
RELEASE="${2:-$(. /etc/os-release && echo "${VERSION_CODENAME}")}"
KEYRING=/etc/apt/keyrings/internal-repo.gpg

if [ "$(id -u)" -ne 0 ]; then
  echo "run with sudo" >&2
  exit 1
fi

echo "== repository: ${REPO_URL} (${RELEASE})"

# 1. Public key (published by the sync instance next to dists/)
install -d -m 0755 /etc/apt/keyrings
curl -fsSL --retry 3 "${REPO_URL}/internal-repo.gpg" -o "${KEYRING}.new"
chmod 0644 "${KEYRING}.new"
mv "${KEYRING}.new" "${KEYRING}"
echo "== signing key:"
gpg --show-keys --with-fingerprint "${KEYRING}" 2>/dev/null || true

# 2. Disable the default sources (deb822 on 24.04+, sources.list on older releases)
for file in /etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list; do
  if [ -s "${file}" ]; then
    mv "${file}" "${file}.disabled"
    echo "== disabled ${file}"
  fi
done

# 3. Internal source (the mirror publishes every pocket merged into one suite / component)
cat >/etc/apt/sources.list.d/internal.sources <<EOF
Types: deb
URIs: ${REPO_URL}
Suites: ${RELEASE}
Components: main
Signed-By: ${KEYRING}
EOF

# 4. The mirror has no translation or Contents indexes
cat >/etc/apt/apt.conf.d/99internal-mirror <<'EOF'
Acquire::Languages "none";
Acquire::IndexTargets::deb::Contents-deb::DefaultEnabled "false";
EOF

# 5. Lookups that need the internet
if command -v pro >/dev/null 2>&1; then
  pro config set apt_news=false >/dev/null 2>&1 || true
fi
if [ -f /etc/default/motd-news ]; then
  sed -i 's/^ENABLED=1/ENABLED=0/' /etc/default/motd-news
fi

apt-get update
echo "== done. Next: sudo apt full-upgrade"
