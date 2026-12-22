#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${MACOS_ROOT}"

APP_NAME="SkyPilot"
BUILD_ROOT="${SKYPILOT_STAGING_DIR:-${MACOS_ROOT}/build}"
APP_BUNDLE="${BUILD_ROOT}/${APP_NAME}.app"
INSTALLED_APP="/Applications/${APP_NAME}.app"
BUNDLE_ID="dev.skypilot.mac"
CONTENTS_DIR="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"

INFO_PLIST="${MACOS_ROOT}/Resources/Info.plist"
ENTITLEMENTS="${MACOS_ROOT}/Resources/SkyPilot.entitlements"
HELPER_APP="${CONTENTS_DIR}/SharedSupport/SkyPilotHelper.app"
HELPER_BIN="${HELPER_APP}/Contents/MacOS/SkyPilotHelper"
AGENTS_DIR="${CONTENTS_DIR}/Library/LaunchAgents"
SIGN_IDENTITY="${SKYPILOT_CODESIGN_IDENTITY:-${DEVELOPER_ID_CERT:--}}"

echo "==> Building ${APP_NAME} release executable via SwiftPM..."
swift build -c release --product SkyPilotApp
swift build -c release --product SkyPilotHelper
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

if [[ -z "${SKYPILOT_STAGING_DIR:-}" ]]; then
    PREVIOUS_APP="${INSTALLED_APP}"
    if [[ ! -d "${PREVIOUS_APP}" ]]; then
        PREVIOUS_APP="${APP_BUNDLE}"
    fi
    PREV_CDHASH="$(extract_cdhash "${PREVIOUS_APP}")"
    # A rebuilt ad-hoc app and agent have new designated requirements.
    if [[ -f "${PREVIOUS_APP}/Contents/Library/LaunchAgents/SkyPilotHelper.plist" ]]; then
        "${PREVIOUS_APP}/Contents/MacOS/SkyPilot" --unregister-helper
    fi
fi

echo "==> Assembling ${APP_BUNDLE}..."
rm -rf "${APP_BUNDLE}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}" "${HELPER_APP}/Contents/MacOS" "${AGENTS_DIR}"

cp "${INFO_PLIST}" "${CONTENTS_DIR}/Info.plist"
printf "APPL????" > "${CONTENTS_DIR}/PkgInfo"
cp "${BUILT_BINARY}" "${MACOS_DIR}/${APP_NAME}"
chmod +x "${MACOS_DIR}/${APP_NAME}"
cp Resources/BlossomOrb.metal Resources/DockMotionBlur.metal "${RESOURCES_DIR}/"
cp Resources/SkyPilotHelper.plist "${AGENTS_DIR}/"
cp Resources/SkyPilotHelper-Info.plist "${HELPER_APP}/Contents/Info.plist"
cp "${BIN_DIR}/SkyPilotHelper" "${HELPER_BIN}"
strip -x "${HELPER_BIN}"

# Strip any Finder/extended attributes before codesigning so strict verification succeeds cleanly.
xattr -cr "${APP_BUNDLE}" 2>/dev/null || true

echo "==> Signing ${HELPER_APP}..."
helper_sign=(--force --options runtime --sign "${SIGN_IDENTITY}")
if [[ "${SIGN_IDENTITY}" != "-" ]]; then
    helper_sign+=(--entitlements Resources/SkyPilotHelper.entitlements)
fi
codesign "${helper_sign[@]}" "${HELPER_APP}"
codesign --verify --strict "${HELPER_APP}"

echo "==> Signing ${APP_BUNDLE} (identity: ${SIGN_IDENTITY}, Hardened Runtime enabled)..."
codesign \
    --force \
    --options runtime \
    --entitlements "${ENTITLEMENTS}" \
    --sign "${SIGN_IDENTITY}" \
    "${APP_BUNDLE}"

echo "==> Verifying code signature..."
codesign --verify --deep --strict "${APP_BUNDLE}"

if [[ -n "${SKYPILOT_STAGING_DIR:-}" ]]; then
    echo "==> Staged and verified: ${APP_BUNDLE}"
    exit 0
fi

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
