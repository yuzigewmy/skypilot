#!/usr/bin/env bash
set -euo pipefail

GATEWAY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../gateway" && pwd)"
export PATH="${PATH}:${HOME}/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin"

echo "==> Building SkyPilot Gateway..."
(cd "${GATEWAY_DIR}" && npm run build)

if [[ "${1:-}" == "--gateway-only" ]]; then
    cd "${GATEWAY_DIR}"
    exec node --env-file-if-exists=.env dist/server.js
fi

# Record machine-local paths outside the signed app. Finder does not inherit the shell's PATH.
RUNTIME_DIR="${SKYPILOT_STAGING_DIR:-${HOME}/Library/Application Support/SkyPilot}"
mkdir -p "${RUNTIME_DIR}"
RUNTIME_DIR="$(cd "${RUNTIME_DIR}" && pwd)"
cd "${GATEWAY_DIR}"
node --env-file-if-exists=.env - "${RUNTIME_DIR}/gateway.json" <<'NODE'
const manifest = {
  node: process.execPath,
  directory: process.cwd(),
  port: Number(process.env.PORT ?? 8787),
};
require("node:fs").writeFileSync(process.argv[2], JSON.stringify(manifest) + "\n");
NODE
