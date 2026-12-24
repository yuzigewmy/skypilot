#!/usr/bin/env bash
# Assemble only the private app. The standalone app and its login item are independent.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

case "${1:-}" in
    "")
        destination=build/companion
        identity=-
        signing=(--timestamp=none)
        host="/Applications/Agnes Harness.app"
        codesign --verify --strict -R='identifier "com.agnesai.harness.desktop"' "$host"
        pin_key=SkyPilotAGHHostCDHash
        pin="$(codesign -dvvv "$host" 2>&1 | sed -n 's/^CDHash=//p')"
        [[ "$pin" =~ ^[a-f0-9]{40}$ ]]
        ;;
    --owner)
        destination=build/companion-owner
        identity=-
        signing=(--timestamp=none)
        pin_key=SkyPilotAGHHostPolicy
        pin=device-owner-v1
        ;;
    --adhoc)
        destination=build/companion-adhoc
        identity=-
        signing=(--timestamp=none)
        pin_key=SkyPilotAGHApprovalKey
        pin="${AGH_APPROVAL_PUBLIC_KEY:?Set the public host approval key}"
        [[ "$pin" =~ ^[A-Za-z0-9+/]{43}=$ ]]
        ;;
    --release)
        destination=build/companion-release
        identity="${DEVELOPER_ID_CERT:?Set the Developer ID Application signing identity}"
        signing=(--timestamp)
        pin_key=SkyPilotAGHHostTeamID
        pin="${AGH_TEAM_ID:?Set the approved AGH Desktop signing team}"
        [[ "$pin" =~ ^[A-Z0-9]{10}$ ]]
        ;;
    *) echo 'Usage: bundle-companion.sh [--owner | --adhoc | --release]' >&2; exit 2 ;;
esac

build=(swift build --arch arm64 -c release -debug-info-format none -Xswiftc -DSKYPILOT_PORTABLE -Xswiftc -DSKYPILOT_AGH_COMPANION)
"${build[@]}" --product SkyPilotApp
binary="$("${build[@]}" --show-bin-path)/SkyPilotApp"
mkdir -p "$destination"
stage="$(mktemp -d "$destination/.stage.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
app="$stage/SkyPilot.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources"
cp Resources/Info.plist "$contents/"
plutil -replace CFBundleShortVersionString -string "$(plutil -extract version raw ../agh-plugin/package.json)" "$contents/Info.plist"
plutil -replace CFBundleIdentifier -string com.agnesai.skypilot.companion "$contents/Info.plist"
plutil -replace NSMicrophoneUsageDescription -string 'SkyPilot uses the microphone for real-time voice guidance with your selected model.' "$contents/Info.plist"
plutil -insert "$pin_key" -string "$pin" "$contents/Info.plist"
printf 'APPL????' > "$contents/PkgInfo"
cp ../LICENSE Resources/BlossomOrb.metal Resources/DockMotionBlur.metal Resources/SkyPilot.icns "$contents/Resources/"
cp "$binary" "$contents/MacOS/SkyPilot"
xattr -cr "$app"
codesign --force --options runtime "${signing[@]}" --entitlements Resources/SkyPilot.entitlements --sign "$identity" "$app"
codesign --verify --strict "$app"
if [[ "${1:-}" == --release ]]; then
    codesign --verify -R='anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' "$app"
fi
rm -rf "$destination/SkyPilot.app"
mv "$app" "$destination/SkyPilot.app"
echo "Staged $destination/SkyPilot.app"
