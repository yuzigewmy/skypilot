#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FIXTURE="$(mktemp -d)"
trap 'rm -rf "${FIXTURE}"' EXIT
export HOME="${FIXTURE}/test user" TMPDIR="${FIXTURE}/tmp" PATH="${FIXTURE}:/usr/bin:/bin"
unset SKYPILOT_CODESIGN_IDENTITY DEVELOPER_ID_CERT ALIYUN_API_KEY GEMINI_API_KEY SKYPILOT_GATEWAY_URL
export KEYCHAIN="${HOME}/Library/Keychains/skypilot-signing.keychain-db"
IDENTITY="${HOME}/Library/Application Support/SkyPilot/codesign-identity"
mkdir -p "${HOME}" "${TMPDIR}" "${FIXTURE}/macos/scripts"
cd "${FIXTURE}"
cp "${ROOT}/start.sh" .
cp "${ROOT}/macos/scripts/"*.sh macos/scripts/
printf '#!/bin/bash\nexit 0\n' > open
cp open macos/scripts/bundle-app.sh
cat > security <<'MOCK'
#!/bin/bash
set -euo pipefail
echo "$1" >> "${HOME}/calls"
if [[ "$1" == "${CANCEL:-}" ]]; then exit 1; fi
case "$1" in
    create-keychain)
        [[ "$2" == -P && "$3" == "${KEYCHAIN}" ]] || exit 1
        touch "${KEYCHAIN}" ;;
    delete-keychain)
        [[ "$2" == "${KEYCHAIN}" ]] || exit 1
        rm "${KEYCHAIN}" ;;
    list-keychains)
        if [[ "$#" == 3 ]]; then
            printf '    "%s"\n' "${HOME}/login.keychain-db" "/other keychain" "${KEYCHAIN}"
        else
            [[ "$4" == -s && "$5" == "${HOME}/login.keychain-db" && "$6" == "/other keychain" && "$7" == "${KEYCHAIN}" && "$#" == 7 ]] || exit 1
        fi ;;
    -i)
        read -r command
        [[ "${command}" == 'import '* && "${command}" == *"-k \"${KEYCHAIN}\""* && "${command}" == *'-T /usr/bin/codesign'* ]] || exit 1
        password="${command#* -P }"
        openssl pkcs12 -in identity.p12 -passin fd:3 -nokeys 3<<<"${password%% *}" |
            openssl x509 -noout -text > "${HOME}/certificate" ;;
    set-key-partition-list)
        [[ "$*" == "set-key-partition-list -S apple-tool:,apple:,codesign: -s ${KEYCHAIN}" ]] || exit 1 ;;
    add-trusted-cert)
        [[ "$*" == "add-trusted-cert -r trustRoot -p codeSign -k ${KEYCHAIN} "* && -s "$8" ]] || exit 1 ;;
    find-identity)
        [[ "$*" == "find-identity -v -p codesigning ${KEYCHAIN}" ]] || exit 1
        echo '  1) 1111111111111111111111111111111111111111 "Unrelated"'
        echo "  2) ${FINGERPRINT} \"SkyPilot Local Signing\"" ;;
    *) exit 2 ;;
esac
MOCK
chmod +x open security macos/scripts/bundle-app.sh

export FINGERPRINT="0123456789ABCDEF0123456789ABCDEF01234567"
./start.sh --setup-signing
[[ "$(<"${IDENTITY}")" == "${FINGERPRINT}" && -z "$(ls -A "${TMPDIR}")" ]] || exit 1
grep -q 'CN *= *SkyPilot Local Signing' "${HOME}/certificate"
grep -A1 'X509v3 Key Usage: critical' "${HOME}/certificate" | grep -q 'Digital Signature'
grep -A1 'X509v3 Extended Key Usage: critical' "${HOME}/certificate" | grep -q 'Code Signing'
grep -q '^set-key-partition-list$' "${HOME}/calls"
grep -q '^add-trusted-cert$' "${HOME}/calls"

# A configured fingerprint may also refer to an untrusted self-signed login identity.
: > "${HOME}/calls"
./start.sh --setup-signing
printf '%040d\n' 9 > "${IDENTITY}"
./start.sh --setup-signing
[[ "$(<"${IDENTITY}")" == "$(printf '%040d' 9)" && ! -s "${HOME}/calls" ]] || exit 1

rm "${IDENTITY}" "${KEYCHAIN}"
export SKYPILOT_GATEWAY_URL=http://localhost
./start.sh --rebuild > output
grep -q -- '--setup-signing' output
SKYPILOT_CODESIGN_IDENTITY=- ./start.sh --rebuild > output
if grep -q -- '--setup-signing' output; then exit 1; fi
[[ ! -s "${HOME}/calls" ]] || exit 1
for step in -i set-key-partition-list add-trusted-cert; do
    if CANCEL="${step}" ./start.sh --setup-signing; then exit 1; fi
    [[ ! -e "${KEYCHAIN}" && ! -e "${IDENTITY}" && -z "$(ls -A "${TMPDIR}")" ]] || exit 1
done
./start.sh --setup-signing
rm "${IDENTITY}"
if FINGERPRINT=invalid ./start.sh --setup-signing; then exit 1; fi
[[ -f "${KEYCHAIN}" && ! -e "${IDENTITY}" ]] || exit 1
