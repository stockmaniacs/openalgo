#!/usr/bin/env bash
# Builds the frontend and assembles the Pages upload folder.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="$here/out"
(cd "$root/frontend" && npm ci && npm run build)
rm -rf "$out" && mkdir -p "$out"
cp -R "$root/frontend/dist/." "$out/"
cp -R "$here/functions" "$out/functions"
cp "$here/_routes.json" "$out/_routes.json"
echo "Ready: $out"
