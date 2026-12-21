#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATEWAY_DIR="${ROOT_DIR}/gateway"
MACOS_DIR="${ROOT_DIR}/macos"
APP_BUNDLE="${MACOS_DIR}/build/SkyPilot.app"
PID_FILE="${GATEWAY_DIR}/.gateway.pid"
LOG_FILE="${GATEWAY_DIR}/gateway.log"

# Ensure Node 24+ from mise / Homebrew is on PATH even when invoked from Finder or non-login shells.
for candidate in \
  "${HOME}/.local/share/mise/shims" \
  "${HOME}/.local/share/mise/installs/node/24.20.0/bin" \
  "/opt/homebrew/bin" \
  "/usr/local/bin"; do
  if [[ -d "${candidate}" ]]; then
    export PATH="${candidate}:${PATH}"
  fi
done

PORT="${PORT:-8787}"
if [[ -f "${GATEWAY_DIR}/.env" ]]; then
  ENV_PORT="$(grep -E '^PORT=' "${GATEWAY_DIR}/.env" | tail -n 1 | cut -d'=' -f2- | tr -d '[:space:]' || true)"
  if [[ -n "${ENV_PORT}" ]]; then
    PORT="${ENV_PORT}"
  fi
fi

stop_all() {
  if [[ -f "${PID_FILE}" ]]; then
    OLD_PID="$(cat "${PID_FILE}" 2>/dev/null || true)"
    if [[ -n "${OLD_PID}" ]] && kill -0 "${OLD_PID}" 2>/dev/null; then
      echo "Stopping SkyPilot Gateway (PID ${OLD_PID})..."
      kill "${OLD_PID}" 2>/dev/null || true
    fi
    rm -f "${PID_FILE}"
  fi
  osascript -e 'tell application id "dev.skypilot.mac" to quit' >/dev/null 2>&1 || true
}

if [[ "${1:-}" == "--stop" ]]; then
  stop_all
  echo "SkyPilot stopped."
  exit 0
fi

if [[ ! -f "${GATEWAY_DIR}/.env" && -z "${ALIYUN_API_KEY:-}" && -z "${GEMINI_API_KEY:-}" ]]; then
  echo "ERROR: Missing ${GATEWAY_DIR}/.env (copy from gateway/.env.example and set your API keys)." >&2
  exit 1
fi

echo "==> [1/3] Building SkyPilot Gateway..."
(cd "${GATEWAY_DIR}" && npm run build >/dev/null)

if [[ ! -x "${APP_BUNDLE}/Contents/MacOS/SkyPilot" || "${1:-}" == "--rebuild" ]]; then
  echo "==> [2/3] Bundling macOS SkyPilot.app..."
  (cd "${MACOS_DIR}" && ./scripts/bundle-app.sh)
else
  echo "==> [2/3] SkyPilot.app bundle present (${APP_BUNDLE})"
fi

if curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
  echo "==> [3/3] SkyPilot Gateway already healthy on http://127.0.0.1:${PORT}"
else
  echo "==> [3/3] Starting SkyPilot Gateway on http://127.0.0.1:${PORT}..."
  (
    cd "${GATEWAY_DIR}"
    nohup npm start >"${LOG_FILE}" 2>&1 &
    echo $! >"${PID_FILE}"
  )

  READY=0
  for _ in {1..30}; do
    if curl -fsS "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 0.2
  done

  if [[ "${READY}" != "1" ]]; then
    echo "ERROR: Gateway failed to become healthy on port ${PORT}. Recent logs:" >&2
    tail -n 30 "${LOG_FILE}" >&2 || true
    exit 1
  fi
  tail -n 2 "${LOG_FILE}" || true
fi

if [[ "${1:-}" != "--gateway-only" ]]; then
  TARGET_APP="${APP_BUNDLE}"
  if [[ -d "/Applications/SkyPilot.app" ]]; then
    TARGET_APP="/Applications/SkyPilot.app"
  fi
  echo "==> Launching ${TARGET_APP}..."
  open "${TARGET_APP}"
fi
