#!/usr/bin/env bash
# Installs the pinned Anubis release (the browser check between NewsMap's edge and the node) for Linux amd64:
#   install-anubis.sh [DEST_DIR] [--tarball FILE]
# DEST_DIR defaults to tools/anubis next to this repo; the binary ends up as DEST_DIR/anubis (what server/anubis.js
# looks for off Windows unless ANUBIS_BIN says otherwise). The archive is checked against a pinned SHA-256 before it
# is unpacked; --tarball uses a file already downloaded (offline install). Idempotent: an installed binary of the same
# version is left alone.
set -euo pipefail

VERSION=1.28.2
SHA256=69fa671d5438e4f54a50128228cf8c901611fea0ef5b25ad33f8514d8d24fe13
NAME="anubis-${VERSION}-linux-amd64"
URL="https://github.com/TecharoHQ/anubis/releases/download/v${VERSION}/${NAME}.tar.gz"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dest="${here}/../../tools/anubis"
tarball=""
while [ $# -gt 0 ]; do
  case "$1" in
    --tarball) tarball="$2"; shift 2 ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) dest="$1"; shift ;;
  esac
done

if [ "$(uname -m)" != "x86_64" ]; then echo "install-anubis: only linux amd64 is pinned here (this is $(uname -m))" >&2; exit 1; fi
mkdir -p "$dest"
dest="$(cd "$dest" && pwd)"
if [ -x "$dest/anubis" ] && [ "$(cat "$dest/VERSION" 2>/dev/null)" = "$VERSION" ]; then
  echo "install-anubis: Anubis $VERSION already in $dest"; exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
if [ -z "$tarball" ]; then
  echo "install-anubis: downloading $URL"
  curl -fsSL --retry 3 -o "$work/a.tar.gz" "$URL"
  tarball="$work/a.tar.gz"
fi
got="$(sha256sum "$tarball" | cut -d' ' -f1)"
if [ "$got" != "$SHA256" ]; then echo "install-anubis: checksum mismatch ($got); refusing to install" >&2; exit 1; fi
tar -xzf "$tarball" -C "$work"
bin="$(find "$work" -type f -name anubis -path '*/bin/*' | head -n1)"
[ -n "$bin" ] || { echo "install-anubis: no bin/anubis in the archive" >&2; exit 1; }
install -m 0755 "$bin" "$dest/anubis.new"
mv -f "$dest/anubis.new" "$dest/anubis"
echo "$VERSION" > "$dest/VERSION"
echo "install-anubis: Anubis $VERSION installed in $dest (SHA-256 verified)"
