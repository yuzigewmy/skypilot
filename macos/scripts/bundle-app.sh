#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${MACOS_ROOT}"

APP_NAME="SkyPilot"
BUILD_ROOT="${MACOS_ROOT}/build"
APP_BUNDLE="${BUILD_ROOT}/${APP_NAME}.app"
INSTALLED_APP="/Applications/${APP_NAME}.app"
BUNDLE_ID="dev.skypilot.mac"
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

extract_cdhash() {
    local target_app="$1"
    if [[ -d "${target_app}" ]]; then
        codesign -dvvv "${target_app}" 2>&1 | awk -F= '/^CDHash=/{print $2; exit}' || true
    fi
}

PREV_CDHASH="$(extract_cdhash "${INSTALLED_APP}")"
if [[ -z "${PREV_CDHASH}" ]]; then
    PREV_CDHASH="$(extract_cdhash "${APP_BUNDLE}")"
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

NEW_CDHASH="$(extract_cdhash "${APP_BUNDLE}")"

if [[ -w "/Applications" ]]; then
    echo "==> Installing ${INSTALLED_APP}..."
    rm -rf "${INSTALLED_APP}"
    cp -R "${APP_BUNDLE}" "${INSTALLED_APP}"
fi

# When using ad-hoc signing (-), macOS TCC pins permissions to the exact binary CDHash.
# Toggling an old switch in System Settings will NOT update a stale CDHash in TCC.db,
# so reset stale TCC records whenever the ad-hoc CDHash changes to allow a clean prompt.
if [[ "${SIGN_IDENTITY}" == "-" && -n "${PREV_CDHASH}" && "${PREV_CDHASH}" != "${NEW_CDHASH}" ]]; then
    echo "==> Ad-hoc CDHash changed (${PREV_CDHASH} -> ${NEW_CDHASH}); resetting stale TCC entries for ${BUNDLE_ID}..."
    tccutil reset ScreenCapture "${BUNDLE_ID}" >/dev/null 2>&1 || true
    tccutil reset Accessibility "${BUNDLE_ID}" >/dev/null 2>&1 || true
fi

echo "==> Packaged and verified: ${APP_BUNDLE}"
