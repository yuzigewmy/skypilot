#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT="$(cd .. && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
BUILD_HOME="${HOME}"
export PATH="$(dirname "$(node -p process.execPath)"):/usr/bin:/bin:/usr/sbin:/sbin"
export npm_config_cache="$(npm config get cache)" npm_config_offline=true
export HOME="${WORK}/Empty Home" SKYPILOT_CODESIGN_IDENTITY=- SKYPILOT_STAGING_DIR="${WORK}/Staging Area"
mkdir -p "${HOME}" "${WORK}/Moved Here"

./scripts/bundle-app.sh --portable
mv "${SKYPILOT_STAGING_DIR}/SkyPilot.app" "${WORK}/Moved Here/"
APP="${WORK}/Moved Here/SkyPilot.app"
NODE="${APP}/Contents/MacOS/node"
GATEWAY="${APP}/Contents/Resources/gateway"

test -x "${NODE}"
test -s "${APP}/Contents/Resources/node-LICENSE"
test -s "${GATEWAY}/dist/server.js"
test -s "${GATEWAY}/node_modules/ws/LICENSE"
test -s "${SKYPILOT_STAGING_DIR}/gateway.env.example"
test -s "${SKYPILOT_STAGING_DIR}/README.txt"
test -z "$(grep -E '_API_KEY=.' "${SKYPILOT_STAGING_DIR}/gateway.env.example")"
test ! -e "${SKYPILOT_STAGING_DIR}/gateway.json"
test ! -e "${HOME}/Library/Application Support/SkyPilot/gateway.json"
test ! -e "${GATEWAY}/node_modules/vitest"
test ! -e "${GATEWAY}/node_modules/typescript"
test -z "$(find "${APP}" \( -name '.env*' -o -name 'gateway.*' -o -name '*.sqlite*' -o -name '*.db' -o -name '*.map' \) -print)"
if LC_ALL=C grep -aFrl -e "${ROOT}" -e "${BUILD_HOME}/" -e "${WORK}" "${APP}"; then
    echo "Build machine path found in the portable app." >&2
    exit 1
fi
codesign --verify --strict "${NODE}"
codesign --verify --strict "${APP}/Contents/SharedSupport/SkyPilotHelper.app"
codesign --verify --deep --strict "${APP}"
env -i HOME="${HOME}" PATH=/usr/bin:/bin "${APP}/Contents/MacOS/SkyPilot" --self-check
env -i HOME="${HOME}" PATH=/usr/bin:/bin "${NODE}" -e 'require("node:sqlite")'

if lsof -nP -iTCP:8787 -sTCP:LISTEN >/dev/null; then
    echo "Skipping only the live gateway test because port 8787 is in use."
    exit 0
fi
SKYPILOT_TEST_PORTABLE_APP="${APP}" swift test --filter LocalGatewayTests/portable \
    -Xswiftc -F -Xswiftc /Library/Developer/CommandLineTools/Library/Developer/Frameworks
codesign --verify --deep --strict "${APP}"
