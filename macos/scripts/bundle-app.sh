#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${MACOS_ROOT}"

swift_build=(swift build -c release)
if [[ "${1:-}" == "--portable" ]]; then
    SKYPILOT_STAGING_DIR="${SKYPILOT_STAGING_DIR:-${MACOS_ROOT}/build/portable}"
    swift_build+=(-debug-info-format none -Xswiftc -DSKYPILOT_PORTABLE)
fi

APP_NAME="SkyPilot"
BUILD_ROOT="${SKYPILOT_STAGING_DIR:-${MACOS_ROOT}/build}"
APP_BUNDLE="${BUILD_ROOT}/${APP_NAME}.app"
INSTALLED_APP="/Applications/${APP_NAME}.app"
CONTENTS_DIR="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"

INFO_PLIST="${MACOS_ROOT}/Resources/Info.plist"
ENTITLEMENTS="${MACOS_ROOT}/Resources/SkyPilot.entitlements"
HELPER_APP="${CONTENTS_DIR}/SharedSupport/SkyPilotHelper.app"
HELPER_BIN="${HELPER_APP}/Contents/MacOS/SkyPilotHelper"
AGENTS_DIR="${CONTENTS_DIR}/Library/LaunchAgents"
SIGN_IDENTITY="${SKYPILOT_CODESIGN_IDENTITY:-${DEVELOPER_ID_CERT:-}}"
if [[ -z "${SIGN_IDENTITY}" ]]; then
    IDENTITY_FILE="${HOME}/Library/Application Support/SkyPilot/codesign-identity"
    if [[ -f "${IDENTITY_FILE}" ]]; then
        SIGN_IDENTITY="$(<"${IDENTITY_FILE}")"
    else
        SIGN_IDENTITY="-"
    fi
fi

if [[ "${1:-}" != "--portable" ]]; then
    "${SCRIPT_DIR}/build-gateway.sh"
fi

echo "==> Building ${APP_NAME} release executable via SwiftPM..."
"${swift_build[@]}" --product SkyPilotApp
"${swift_build[@]}" --product SkyPilotHelper
BIN_DIR="$("${swift_build[@]}" --show-bin-path)"
BUILT_BINARY="${BIN_DIR}/SkyPilotApp"

if [[ ! -x "${BUILT_BINARY}" ]]; then
    echo "error: expected release binary not found at ${BUILT_BINARY}" >&2
    exit 1
fi

unregister_helper() {
    local PREVIOUS_APP="$1"
    # A rebuilt ad-hoc app and agent have new designated requirements.
    if [[ -f "${PREVIOUS_APP}/Contents/Library/LaunchAgents/SkyPilotHelper.plist" ]]; then
        "${PREVIOUS_APP}/Contents/MacOS/SkyPilot" --unregister-helper
    fi
}

if [[ -z "${SKYPILOT_STAGING_DIR:-}" && ! -d "${INSTALLED_APP}" ]]; then
    unregister_helper "${APP_BUNDLE}"
fi

echo "==> Assembling ${APP_BUNDLE}..."
rm -rf "${APP_BUNDLE}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}" "${HELPER_APP}/Contents/MacOS" "${AGENTS_DIR}"

cp "${INFO_PLIST}" "${CONTENTS_DIR}/Info.plist"
printf "APPL????" > "${CONTENTS_DIR}/PkgInfo"
cp "${BUILT_BINARY}" "${MACOS_DIR}/${APP_NAME}"
chmod +x "${MACOS_DIR}/${APP_NAME}"
cp Resources/BlossomOrb.metal Resources/DockMotionBlur.metal Resources/SkyPilot.icns "${RESOURCES_DIR}/"
cp Resources/SkyPilotHelper.plist "${AGENTS_DIR}/"
cp Resources/SkyPilotHelper-Info.plist "${HELPER_APP}/Contents/Info.plist"
cp "${BIN_DIR}/SkyPilotHelper" "${HELPER_BIN}"
strip -x "${HELPER_BIN}"

if [[ "${1:-}" == "--portable" ]]; then
    "${SCRIPT_DIR}/bundle-gateway.sh" "${CONTENTS_DIR}"
    cp Resources/Portable/{gateway.env.example,README.txt} "${BUILD_ROOT}/"
fi

# Strip any Finder/extended attributes before codesigning so strict verification succeeds cleanly.
xattr -cr "${APP_BUNDLE}" 2>/dev/null || true

if [[ "${1:-}" == "--portable" ]]; then
    codesign --force --options runtime --entitlements Resources/Node.entitlements --sign "${SIGN_IDENTITY}" "${MACOS_DIR}/node"
    codesign --verify --strict "${MACOS_DIR}/node"
fi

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

if [[ -w "/Applications" ]]; then
    echo "==> Installing ${INSTALLED_APP}..."
    unregister_helper "${INSTALLED_APP}"
    rm -rf "${INSTALLED_APP}"
    mv "${APP_BUNDLE}" "${INSTALLED_APP}"
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "${APP_BUNDLE}" >/dev/null 2>&1 || true
    echo "==> Packaged and verified: ${INSTALLED_APP}"
else
    echo "==> Packaged and verified: ${APP_BUNDLE}"
fi
