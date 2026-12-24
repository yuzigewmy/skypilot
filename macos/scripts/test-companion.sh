#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

./scripts/bundle-companion.sh
app="build/companion/SkyPilot.app"
plist="$app/Contents/Info.plist"
test "$(plutil -extract CFBundleIdentifier raw "$plist")" = com.agnesai.skypilot.companion
test "$(plutil -extract CFBundleExecutable raw "$plist")" = SkyPilot
test "$(plutil -extract LSMinimumSystemVersion raw "$plist")" = 14.0
test "$(plutil -extract SkyPilotAGHHostCDHash raw "$plist" | wc -c | tr -d ' ')" = 41
if plutil -extract SkyPilotAGHHostTeamID raw "$plist" &>/dev/null; then exit 1; fi
test "$(ls -A "$app/Contents/MacOS")" = SkyPilot
test ! -e "$app/Contents/Library"
test ! -e "$app/Contents/SharedSupport"
test "$(ls -A "$app/Contents/Resources" | LC_ALL=C sort)" = $'BlossomOrb.metal\nDockMotionBlur.metal\nLICENSE\nSkyPilot.icns'
cmp ../LICENSE "$app/Contents/Resources/LICENSE"
test "$(lipo -archs "$app/Contents/MacOS/SkyPilot")" = arm64
codesign --verify --strict --deep "$app"
if LC_ALL=C grep -aFrl -e "$PWD" -e "$HOME/" "$app"; then
    echo 'Build machine path in companion bundle' >&2
    exit 1
fi
"$app/Contents/MacOS/SkyPilot" --self-check | grep -F 'bundle=com.agnesai.skypilot.companion'
for arg in '' --version --unregister-helper --check-permissions; do
    code=0
    message="$("$app/Contents/MacOS/SkyPilot" ${arg:+"$arg"} 3<&- 2>&1)" || code=$?
    test "$code" = 1
    test "$message" = 'SkyPilot requires a valid launch from Agnes Harness.'
done
