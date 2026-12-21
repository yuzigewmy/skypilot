#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${MACOS_ROOT}"

APP_NAME="SkyPilot"
BUILD_ROOT="${MACOS_ROOT}/build"
APP_BUNDLE="${BUILD_ROOT}/${APP_NAME}.app"
CONTENTS_DIR="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"

INFO_PLIST="${MACOS_ROOT}/Resources/Info.plist"
ENTITLEMENTS="${MACOS_ROOT}/Resources/SkyPilot.entitlements"
METAL_SHADER="${MACOS_ROOT}/Resources/BlossomOrb.metal"

echo "==> Building ${APP_NAME} release executable via SwiftPM..."
swift build -c release --product SkyPilotApp
BIN_DIR="$(swift build -c release --show-bin-path)"
BUILT_BINARY="${BIN_DIR}/SkyPilotApp"

if [[ ! -x "${BUILT_BINARY}" ]]; then
    echo "error: expected release binary not found at ${BUILT_BINARY}" >&2
    exit 1
fi

echo "==> Assembling ${APP_BUNDLE}..."
rm -rf "${APP_BUNDLE}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

cp "${INFO_PLIST}" "${CONTENTS_DIR}/Info.plist"
printf "APPL????" > "${CONTENTS_DIR}/PkgInfo"
cp "${BUILT_BINARY}" "${MACOS_DIR}/${APP_NAME}"
chmod +x "${MACOS_DIR}/${APP_NAME}"
cp "${METAL_SHADER}" "${RESOURCES_DIR}/BlossomOrb.metal"

# Strip any Finder/extended attributes before codesigning so strict verification succeeds cleanly.
xattr -cr "${APP_BUNDLE}" 2>/dev/null || true

SIGN_IDENTITY="${DEVELOPER_ID_CERT:--}"
echo "==> Signing ${APP_BUNDLE} (identity: ${SIGN_IDENTITY}, Hardened Runtime enabled)..."
codesign \
    --force \
    --options runtime \
    --entitlements "${ENTITLEMENTS}" \
    --sign "${SIGN_IDENTITY}" \
    "${APP_BUNDLE}"

echo "==> Verifying code signature..."
codesign --verify --deep --strict "${APP_BUNDLE}"

echo "==> Packaged and verified: ${APP_BUNDLE}"
