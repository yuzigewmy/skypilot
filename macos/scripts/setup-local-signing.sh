#!/usr/bin/env bash
set -euo pipefail
umask 077

KEYCHAIN="${HOME}/Library/Keychains/skypilot-signing.keychain-db"
IDENTITY_FILE="${HOME}/Library/Application Support/SkyPilot/codesign-identity"

if [[ -n "${SKYPILOT_CODESIGN_IDENTITY:-${DEVELOPER_ID_CERT:-}}" || -s "${IDENTITY_FILE}" ]]; then
    echo "SkyPilot already has a signing identity configured. Keeping it unchanged."
    exit 0
fi

mkdir -p "$(dirname "${KEYCHAIN}")" "$(dirname "${IDENTITY_FILE}")"
if [[ ! -f "${KEYCHAIN}" ]]; then
    WORK_DIR="$(mktemp -d)"
    trap 'rm -rf "${WORK_DIR}"' EXIT
    cd "${WORK_DIR}"
    cat > signing.cnf <<'EOF'
[req]
prompt = no
distinguished_name = dn
x509_extensions = signing
[dn]
CN = SkyPilot Local Signing
[signing]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF

    # Keep the temporary passphrase out of process arguments and shell history.
    PASSPHRASE="$(openssl rand -hex 32)"
    openssl req -x509 -newkey rsa:2048 -days 3650 -sha256 -config signing.cnf \
        -keyout key.pem -out cert.pem -passout fd:3 3<<<"${PASSPHRASE}"
    openssl pkcs12 -export -inkey key.pem -in cert.pem -out identity.p12 \
        -passin fd:3 -passout fd:4 3<<<"${PASSPHRASE}" 4<<<"${PASSPHRASE}"

    echo "Choose a password for the SkyPilot signing keychain and enter it again when prompted."
    security create-keychain -P "${KEYCHAIN}"
    (
        trap 'security delete-keychain "${KEYCHAIN}"' EXIT
        security -i <<<"import identity.p12 -f pkcs12 -x -P ${PASSPHRASE} -T /usr/bin/codesign -k \"${KEYCHAIN}\""
        security set-key-partition-list -S apple-tool:,apple:,codesign: -s "${KEYCHAIN}" >/dev/null
        security add-trusted-cert -r trustRoot -p codeSign -k "${KEYCHAIN}" cert.pem
        trap - EXIT
    )
fi

FINGERPRINT="$(security find-identity -v -p codesigning "${KEYCHAIN}" |
    awk '/"SkyPilot Local Signing"$/ { print $2 }')"
if [[ ! "${FINGERPRINT}" =~ ^[[:xdigit:]]{40}$ ]]; then
    echo "No unique valid SkyPilot Local Signing identity found in ${KEYCHAIN}." >&2
    exit 1
fi

# create-keychain can add the new keychain to the search list automatically.
SEARCH_LIST="$(security list-keychains -d user)"
KEYCHAINS=()
while IFS='"' read -r _ path _; do
    if [[ -n "${path}" && "${path}" != "${KEYCHAIN}" ]]; then
        KEYCHAINS+=("${path}")
    fi
done <<<"${SEARCH_LIST}"
KEYCHAINS+=("${KEYCHAIN}")
security list-keychains -d user -s "${KEYCHAINS[@]}"
printf '%s\n' "${FINGERPRINT}" > "${IDENTITY_FILE}"
echo "SkyPilot Local Signing is ready. Run ./start.sh --rebuild to use it."
