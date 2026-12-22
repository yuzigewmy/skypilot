#!/usr/bin/env bash
set -euo pipefail

CONTENTS="$(cd "$1" && pwd)"
GATEWAY="${CONTENTS}/Resources/gateway"
NODE="$(node -p process.execPath)"
if [[ "$(node -p process.versions.node)" != 24.* || "$(lipo -archs "${NODE}")" != arm64 ]] ||
    otool -L "${NODE}" | tail -n +2 | grep -Ev '^[[:space:]]+(/usr/lib/|/System/Library/)'; then
    echo "error: use a standalone arm64 Node.js 24 distribution with only macOS system libraries." >&2
    exit 1
fi

echo "==> Bundling Node.js $(node --version) and SkyPilot Gateway..."
cp "${NODE}" "${CONTENTS}/MacOS/node"
cp "$(dirname "${NODE}")/../LICENSE" "${CONTENTS}/Resources/node-LICENSE"

cd "$(dirname "${BASH_SOURCE[0]}")/../../gateway"
npm run build -- --outDir "${GATEWAY}/dist" --sourceMap false --declaration false
cp package.json package-lock.json "${GATEWAY}/"
cd "${GATEWAY}"
npm ci --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund
rm package-lock.json node_modules/.package-lock.json
find node_modules -name '*.map' -delete
