#!/usr/bin/env bash
# Installs (or updates) the NewsMap pipeline as the systemd service sphere-newsmap. Idempotent; run as root from a
# checkout of the repo:
#   sudo deploy/linux/install.sh [--start] [--enable] [--prefix DIR] [--no-anubis] [--anubis-tarball FILE]
#     --start            enable and start the service at the end (otherwise nothing is started)
#     --enable           enable it at boot without starting it now
#     --prefix DIR       code folder (default /opt/sphere/newsmap)
#     --no-anubis        do not install Anubis (ANUBIS_ENABLED=false, or ANUBIS_BIN points elsewhere)
#     --anubis-tarball   install Anubis from an already downloaded release archive
# What it does: copies the code to the prefix (root-owned, read-only to the service), runs npm ci --omit=dev there,
# installs Anubis (pinned, checksum-checked), creates the user newsmap and /var/lib/sphere/newsmap, writes
# /etc/sphere/newsmap.env from the example only if it does not exist (mode 600), and installs the unit.
set -euo pipefail

prefix=/opt/sphere/newsmap
data=/var/lib/sphere/newsmap
envfile=/etc/sphere/newsmap.env
unit=/etc/systemd/system/sphere-newsmap.service
start=0; enable=0; anubis=1; tarball=""
while [ $# -gt 0 ]; do
  case "$1" in
    --start) start=1; enable=1; shift ;;
    --enable) enable=1; shift ;;
    --prefix) prefix="$2"; shift 2 ;;
    --no-anubis) anubis=0; shift ;;
    --anubis-tarball) tarball="$2"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "install.sh: unknown option $1" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" -eq 0 ] || { echo "install.sh: run as root" >&2; exit 1; }
src="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
say() { echo "install.sh: $*"; }

# ---- Node 22+ ----
node_bin="$(command -v node || true)"
[ -n "$node_bin" ] || { echo "install.sh: node not found (Node 22 or newer is needed)" >&2; exit 1; }
node_bin="$(readlink -f "$node_bin")"
major="$("$node_bin" -p 'process.versions.node.split(".")[0]')"
[ "$major" -ge 22 ] || { echo "install.sh: Node $major found, 22 or newer is needed" >&2; exit 1; }
command -v npm >/dev/null || { echo "install.sh: npm not found" >&2; exit 1; }
command -v rsync >/dev/null || { echo "install.sh: rsync not found (apt-get install rsync)" >&2; exit 1; }

# ---- user and folders ----
if ! getent group newsmap >/dev/null; then groupadd --system newsmap; say "made group newsmap"; fi
if ! id newsmap >/dev/null 2>&1; then
  useradd --system --gid newsmap --home-dir "$data/home" --no-create-home --shell /usr/sbin/nologin newsmap
  say "made user newsmap"
fi
install -d -m 0755 /var/lib/sphere
install -d -m 0750 -o newsmap -g newsmap "$data" "$data/home"
install -d -m 0755 /etc/sphere "$(dirname "$prefix")"
install -d -m 0755 "$prefix"

# ---- code ----
# Only what the server needs: no .git, no node_modules, no .env, and of data/ only the curated source lists that git
# tracks (runtime state lives in $data). tools/ (Anubis) and node_modules in the prefix survive --delete.
curated=()
while IFS= read -r line; do curated+=(--include "/data/${line#!data/}"); done < <(grep '^!data/' "$src/.gitignore")
rsync -rlt --delete --chmod=D755,F644 \
  --exclude '/.git' --exclude '/node_modules' --exclude '/tools' --exclude '/.claude' \
  --include '/.env.example' --exclude '/.env' --exclude '/.env.*' \
  --include '/data/' "${curated[@]}" --exclude '/data/*' \
  --exclude '*.log' --exclude '*.heapsnapshot' --exclude '*.heapprofile' \
  "$src/" "$prefix/"
chown -R root:root "$prefix"
# Files copied from a Windows checkout arrive executable; rsync leaves unchanged files' modes alone, so normalise.
find "$prefix" \( -path "$prefix/node_modules" -o -path "$prefix/tools" \) -prune -o -type f -perm /111 -exec chmod 0644 {} +
chmod 0755 "$prefix"/deploy/linux/*.sh "$prefix"/.githooks/* 2>/dev/null || true
say "code copied to $prefix"

# ---- dependencies (again only when package-lock.json changed) ----
lock_sum="$(sha256sum "$prefix/package-lock.json" | cut -d' ' -f1)"
if [ "$(cat "$prefix/node_modules/.installed-lock" 2>/dev/null)" != "$lock_sum" ]; then
  say "npm ci --omit=dev"
  (cd "$prefix" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
  echo "$lock_sum" > "$prefix/node_modules/.installed-lock"
  chown -R root:root "$prefix/node_modules"; chmod -R u=rwX,go=rX "$prefix/node_modules"
else
  say "dependencies up to date"
fi

# ---- Anubis ----
if [ "$anubis" -eq 1 ]; then
  bash "$src/deploy/linux/install-anubis.sh" "$prefix/tools/anubis" ${tarball:+--tarball "$tarball"}
  chown -R root:root "$prefix/tools"
fi

# ---- settings ----
if [ ! -e "$envfile" ]; then
  install -m 0600 -o root -g root "$src/deploy/linux/newsmap.env.example" "$envfile"
  say "wrote $envfile from the example: fill it in (database URL, keys) before starting"
else
  chmod 0600 "$envfile"
  say "$envfile kept as it is"
fi

# ---- unit ----
tmp="$(mktemp)"
sed -e "s#@NODE@#${node_bin}#" -e "s#/opt/sphere/newsmap#${prefix}#g" "$src/deploy/linux/sphere-newsmap.service" > "$tmp"
if ! cmp -s "$tmp" "$unit" 2>/dev/null; then install -m 0644 "$tmp" "$unit"; say "installed $unit"; fi
rm -f "$tmp"
systemctl daemon-reload
if [ "$enable" -eq 1 ]; then systemctl enable sphere-newsmap.service >/dev/null; say "enabled at boot"; fi
if [ "$start" -eq 1 ]; then
  systemctl restart sphere-newsmap.service
  say "started; logs: journalctl -u sphere-newsmap -f"
else
  say "not started (systemctl start sphere-newsmap, or re-run with --start)"
fi
