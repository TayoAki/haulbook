#!/usr/bin/env bash
# Install HaulBook Docs and HaulBook PDF (web bundles, and optionally the Linux CLIs) for this checkout.
# They are not in git (about 140 MB of web files, 160 MB of CLIs).
#
#   scripts/fetch-editors.sh --from /path/to/craft            # copy from a local build (dist/docs, dist/pdf, bin/)
#   EDITORS_BUNDLE_URL=https://.../haulbook-editors-1.0.tar.gz scripts/fetch-editors.sh
#       # download a release tarball holding docs/ and pdf/ (and optionally bin/haulbook-docs-cli, bin/haulbook-pdf-cli)
#   EDITORS_BUNDLE_SHA256=<hex>     check the tarball before unpacking (recommended)
#   --to DIR        where the web bundles go (default app/web/editors; app/web/server.mjs serves it, or set EDITORS_DIR)
#   --bin-to DIR    also install the CLIs there (default: skip). Then set DOCS_CLI_PATH / PDF_CLI_PATH on the API.
#   --compress      write .gz copies beside .wasm/.js (server.mjs serves them to browsers that accept gzip)
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
from="" to="$here/app/web/editors" binto="" compress=0
while [ $# -gt 0 ]; do
  case "$1" in
    --from) from="$2"; shift 2;;
    --to) to="$2"; shift 2;;
    --bin-to) binto="$2"; shift 2;;
    --compress) compress=1; shift;;
    -h|--help) sed -n 2,14p "$0"; exit 0;;
    *) echo "unknown option $1" >&2; exit 64;;
  esac
done

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
if [ -z "$from" ]; then
  url="${EDITORS_BUNDLE_URL:-}"
  [ -n "$url" ] || { echo "Set EDITORS_BUNDLE_URL or pass --from <dir with dist/docs, dist/pdf>." >&2; exit 64; }
  echo "Downloading $url"
  curl -fL --retry 3 -o "$work/bundle.tgz" "$url"
  if [ -n "${EDITORS_BUNDLE_SHA256:-}" ]; then
    echo "${EDITORS_BUNDLE_SHA256}  $work/bundle.tgz" | sha256sum -c -
  fi
  mkdir "$work/x"
  tar -xzf "$work/bundle.tgz" -C "$work/x" --no-same-owner
  src="$work/x"; [ -d "$src/dist" ] && src="$src/dist"
  bin="$work/x/bin"
else
  src="$from"; [ -d "$from/dist/docs" ] && src="$from/dist"
  bin="$from/bin"
fi
for app in docs pdf; do
  [ -f "$src/$app/index.html" ] || { echo "No $app/index.html under $src" >&2; exit 1; }
done

mkdir -p "$to"
for app in docs pdf; do
  rm -rf "$to/$app.new"; cp -r "$src/$app" "$to/$app.new"
  rm -f "$to/$app.new/.trunk-lock"
  if [ $compress = 1 ]; then find "$to/$app.new" -type f \( -name '*.wasm' -o -name '*.js' \) -size +20k -exec gzip -k -9 -f {} \;; fi
  rm -rf "$to/$app.old"; [ -d "$to/$app" ] && mv "$to/$app" "$to/$app.old"
  mv "$to/$app.new" "$to/$app"; rm -rf "$to/$app.old"
done
echo "Web bundles in $to ($(du -sh "$to" | cut -f1))."

if [ -n "$binto" ]; then
  mkdir -p "$binto"
  for c in haulbook-docs-cli haulbook-pdf-cli; do
    if [ -f "$bin/$c" ]; then install -m 0755 "$bin/$c" "$binto/$c"; echo "Installed $binto/$c"; else echo "No $c in the bundle (skipped)"; fi
  done
  echo "Set DOCS_CLI_PATH=$binto/haulbook-docs-cli and PDF_CLI_PATH=$binto/haulbook-pdf-cli on the API."
fi
