#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATEWAY_DIR="${ROOT_DIR}/gateway"
MACOS_DIR="${ROOT_DIR}/macos"
APP_BUNDLE="${MACOS_DIR}/build/SkyPilot.app"
GUI_DOMAIN="gui/$(id -u)"

stop_all() {
  local target="${APP_BUNDLE}"
  if [[ -d "/Applications/SkyPilot.app" ]]; then
    target="/Applications/SkyPilot.app"
  fi
  if [[ -f "${target}/Contents/Library/LaunchAgents/SkyPilotHelper.plist" ]]; then
    "${target}/Contents/MacOS/SkyPilot" --unregister-helper
  fi
  launchctl bootout "${GUI_DOMAIN}/dev.skypilot.helper" >/dev/null 2>&1 || true
  osascript -l JavaScript <<'JXA'
ObjC.import("AppKit")
$.NSRunningApplication.runningApplicationsWithBundleIdentifier("dev.skypilot.mac").js.forEach(app => app.terminate)
JXA
}

if [[ "${1:-}" == "--setup-signing" ]]; then
  exec "${MACOS_DIR}/scripts/setup-local-signing.sh"
fi

if [[ "${1:-}" == "--stop" ]]; then
  stop_all
  echo "SkyPilot stopped."
  exit 0
fi

if [[ ! -f "${GATEWAY_DIR}/.env" && -z "${ALIYUN_API_KEY:-}" && -z "${GEMINI_API_KEY:-}" && -z "${SKYPILOT_GATEWAY_URL:-}" ]]; then
  echo "ERROR: Missing ${GATEWAY_DIR}/.env (copy from gateway/.env.example and set your API keys)." >&2
  exit 1
fi

if [[ "${1:-}" == "--gateway-only" ]]; then
  exec "${MACOS_DIR}/scripts/build-gateway.sh" --gateway-only
fi

if [[ ( ! -x "/Applications/SkyPilot.app/Contents/MacOS/SkyPilot" && ! -x "${APP_BUNDLE}/Contents/MacOS/SkyPilot" ) || "${1:-}" == "--rebuild" ]]; then
  if [[ -z "${SKYPILOT_CODESIGN_IDENTITY:-${DEVELOPER_ID_CERT:-}}" && ! -f "${HOME}/Library/Application Support/SkyPilot/codesign-identity" ]]; then
    echo "Tip: Run ./start.sh --setup-signing to keep the same signing identity across rebuilds."
  fi
  "${MACOS_DIR}/scripts/bundle-app.sh"
else
  "${MACOS_DIR}/scripts/build-gateway.sh"
fi

TARGET_APP="${APP_BUNDLE}"
if [[ -d "/Applications/SkyPilot.app" ]]; then
  TARGET_APP="/Applications/SkyPilot.app"
fi
echo "==> Launching ${TARGET_APP}..."
open "${TARGET_APP}"
