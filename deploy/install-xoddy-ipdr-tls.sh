#!/usr/bin/env bash
# Installs capability only. Does not opt in, change a virtual host, reload
# Nginx, activate HTTPS, send a redirect, or touch collector configuration.
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/xoddy-ipdr}"
API_SERVICE="${API_SERVICE:-xoddy-ipdr}"
if [[ "$EUID" -ne 0 ]]; then echo "Run this installer as root." >&2; exit 1; fi
if [[ ! -x /usr/bin/node || ! -x /usr/sbin/visudo ]]; then
  echo "TLS activation unavailable: /usr/bin/node and sudo/visudo are required."
  exit 0
fi
if ! /usr/bin/node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then
  echo "TLS activation unavailable: /usr/bin/node must be Node.js 20 or newer."
  exit 0
fi
source_file="$APP_DIR/artifacts/api-server/dist/ssl-helper.mjs"
if [[ ! -f "$source_file" ]]; then
  echo "TLS helper not yet built. Run the normal updater to build and install it."
  exit 0
fi
service_user="$(systemctl show "$API_SERVICE" --property=User --value)"
if [[ ! "$service_user" =~ ^[a-z_][a-z0-9_-]*\$?$ || "$service_user" == root ]]; then
  echo "TLS activation unavailable: configure a dedicated non-root API service user."
  exit 0
fi
# Never install privileged executable/configuration beneath a writable or symlink parent.
for directory in /usr/local /usr/local/sbin /usr/local/libexec /etc/xoddy-ipdr /etc/xoddy-ipdr/tls; do
  if [[ -L "$directory" ]]; then echo "Unsafe TLS installation path." >&2; exit 1; fi
  if [[ -e "$directory" ]]; then
    if [[ "$(stat -c %u "$directory")" != 0 ]] || (( (8#$(stat -c %a "$directory") & 8#022) != 0 )); then
      echo "TLS installation parents must be root owned and not group/world writable." >&2; exit 1
    fi
  else
    install -d -o root -g root -m 0755 "$directory"
  fi
done
chmod 0700 /etc/xoddy-ipdr/tls
install -o root -g root -m 0600 "$source_file" /usr/local/libexec/xoddy-ipdr-tls.mjs
install -o root -g root -m 0755 "$APP_DIR/deploy/xoddy-ipdr-tls" /usr/local/sbin/xoddy-ipdr-tls
if [[ ! -e /etc/xoddy-ipdr/tls/http.inc ]]; then
  printf '# Managed redirect disabled.\n' > /etc/xoddy-ipdr/tls/http.inc
  chmod 0600 /etc/xoddy-ipdr/tls/http.inc
fi
sudoers="$(mktemp)"
trap 'rm -f "$sudoers"' EXIT
printf '%s ALL=(root) NOPASSWD:NOSETENV: /usr/local/sbin/xoddy-ipdr-tls ""\n' "$service_user" > "$sudoers"
/usr/sbin/visudo -cf "$sudoers"
install -o root -g root -m 0440 "$sudoers" /etc/sudoers.d/xoddy-ipdr-tls
echo "Installed TLS helper for $service_user; activation remains unavailable until root completes the documented Nginx opt-in."
