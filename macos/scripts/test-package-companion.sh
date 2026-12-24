#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export HOME="$work/Empty Home" PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset DEVELOPER_ID_CERT SKYPILOT_TEAM_ID AGH_TEAM_ID NOTARY_KEYCHAIN_PROFILE
app=build/companion/SkyPilot.app
contents="$app/Contents"
mkdir -p "$HOME" "$work/scripts" "$work/$contents/"{MacOS,Resources}
cp scripts/package-companion.sh "$work/scripts/"
cp Resources/Info.plist "$work/$contents/"
cp ../LICENSE Resources/{BlossomOrb.metal,DockMotionBlur.metal,SkyPilot.icns} "$work/$contents/Resources/"
mkdir "$work/agh-plugin"
cp ../agh-plugin/package.json "$work/agh-plugin/"
mkdir "$work/macos"
mv "$work/scripts" "$work/build" "$work/macos/"
cd "$work/macos"

# Use a disposable ad hoc bundle without inspecting or starting an installed app.
plist="$contents/Info.plist"
plutil -replace CFBundleIdentifier -string com.agnesai.skypilot.companion "$plist"
plutil -insert SkyPilotAGHHostCDHash -string 0123456789abcdef0123456789abcdef01234567 "$plist"
printf 'APPL????' > "$contents/PkgInfo"
binary="$contents/MacOS/SkyPilot"
echo 'int main(void) { return 0; }' > main.c
clang -arch arm64 main.c -o "$binary"
sign() {
    codesign --force --sign - --timestamp=none "$@" "$app"
}
sign --options runtime
xattr -w com.skypilot.test excluded "$contents/PkgInfo"

reject() {
    if ./scripts/package-companion.sh "$@" > log 2>&1; then
        echo "Unexpected packaging success for $*" >&2
        exit 1
    fi
}
reject
reject --release
grep -q -- '--submit-notarization' log
reject --release --submit-notarization
grep -q DEVELOPER_ID_CERT log
DEVELOPER_ID_CERT=- reject --release --submit-notarization
grep -q 'Developer ID' log
DEVELOPER_ID_CERT=unused reject --release --submit-notarization
grep -q NOTARY_KEYCHAIN_PROFILE log
DEVELOPER_ID_CERT=unused NOTARY_KEYCHAIN_PROFILE=unused reject --release --submit-notarization
grep -q SKYPILOT_TEAM_ID log
DEVELOPER_ID_CERT=unused NOTARY_KEYCHAIN_PROFILE=unused SKYPILOT_TEAM_ID=ABCDEF1234 reject --release --submit-notarization
grep -q AGH_TEAM_ID log
test ! -e build/companion-release

./scripts/package-companion.sh --local
output=build/companion-local
filename=SkyPilot-companion-0.1.0-darwin-arm64.tar.gz
archive="$output/$filename"
metadata="$output/companion.json"
digest="$(shasum -a 256 "$archive" | cut -d ' ' -f1)"
test "$(plutil -extract version raw "$metadata")" = 0.1.0
test "$(plutil -extract platform raw "$metadata")" = darwin
test "$(plutil -extract arch raw "$metadata")" = arm64
test "$(plutil -extract url raw "$metadata")" = "https://github.com/yuzigewmy/skypilot/releases/download/v0.1.0/$filename"
test "$(plutil -extract size raw -expect integer "$metadata")" = "$(stat -f %z "$archive")"
test "$(plutil -extract sha256 raw "$metadata")" = "$digest"
test "$(plutil -extract localOnly raw -expect bool "$metadata")" = true
plutil -convert json -o - "$metadata" | grep -q '"teamId":null'
plutil -convert json -o - "$metadata" | grep -q '"hostTeamId":null'
gzip -dc "$archive" > app.tar
test "$(od -An -j 257 -N 8 -tx1 app.tar | tr -d ' \n')" = 7573746172003030
diff -u <(cd build/companion && find SkyPilot.app | sort) <(tar -tf app.tar | sed 's|/$||' | sort)
tar -xf app.tar
if xattr -p com.skypilot.test SkyPilot.app/Contents/PkgInfo &>/dev/null; then exit 1; fi
diff -r "$app" SkyPilot.app
codesign --verify --strict --deep SkyPilot.app

touch "$contents/.env"
reject --local
unlink "$contents/.env"
mv "$contents/PkgInfo" PkgInfo
ln -s "$PWD/PkgInfo" "$contents/PkgInfo"
reject --local
unlink "$contents/PkgInfo"
ln PkgInfo "$contents/PkgInfo"
reject --local
unlink PkgInfo
chmod -x "$binary"
reject --local
chmod +x "$binary"
mv "$binary" arm64
clang -arch x86_64 main.c -o "$binary"
sign --options runtime
reject --local
grep -q arm64 log
mv arm64 "$binary"
sign
reject --local
grep -q 'Hardened runtime' log
plutil -replace CFBundleIdentifier -string dev.skypilot.mac "$plist"
sign --options runtime
reject --local
plutil -replace CFBundleIdentifier -string com.agnesai.skypilot.companion "$plist"
plutil -replace CFBundleShortVersionString -string 0.2.0 "$plist"
sign --options runtime
reject --local
plutil -replace CFBundleShortVersionString -string 0.1.0 "$plist"
plutil -insert SkyPilotAGHHostTeamID -string ABCDEF1234 "$plist"
sign --options runtime
reject --local
plutil -remove SkyPilotAGHHostTeamID "$plist"
sign --options runtime
echo changed >> "$contents/Resources/BlossomOrb.metal"
reject --local
test "$(shasum -a 256 "$archive" | cut -d ' ' -f1)" = "$digest"
test ! -e build/companion-release

# Exercise the release checks on an actual ad hoc signature with notarization disabled.
mkdir build/companion-release
mv SkyPilot.app build/companion-release/
app=build/companion-release/SkyPilot.app
plutil -remove SkyPilotAGHHostCDHash "$app/Contents/Info.plist"
plutil -insert SkyPilotAGHHostTeamID -string ABCDEF1234 "$app/Contents/Info.plist"
sign --options runtime
ln -s /usr/bin/true scripts/bundle-companion.sh
ln -s /usr/bin/false scripts/xcrun
PATH="$PWD/scripts:$PATH" DEVELOPER_ID_CERT=unused NOTARY_KEYCHAIN_PROFILE=unused \
    SKYPILOT_TEAM_ID=ABCD123456 AGH_TEAM_ID=ABCDEF1234 reject --release --submit-notarization
grep -q 'Unexpected signing team' log
test ! -e build/companion-release/companion.json

# A local host pin and a release approval key are different distribution modes.
mkdir build/companion-adhoc
mv "$app" build/companion-adhoc/
app=build/companion-adhoc/SkyPilot.app
plist="$app/Contents/Info.plist"
plutil -remove SkyPilotAGHHostTeamID "$plist"
plutil -insert SkyPilotAGHApprovalKey -string 'y7KyrhHLy+5rgHNuH1eK9W/1G+g3Ic8vg55Qc16z1r0=' "$plist"
sign --options runtime
./scripts/package-companion.sh --adhoc
proof=build/companion-adhoc/companion.json
test "$(plutil -extract signing raw "$proof")" = adhoc
test "$(plutil -extract hostKey raw "$proof")" = "$(plutil -extract SkyPilotAGHApprovalKey raw "$plist")"
test "$(plutil -extract cdHash raw "$proof")" = "$(codesign -dvvv "$app" 2>&1 | sed -n 's/^CDHash=//p')"
plutil -insert SkyPilotAGHHostCDHash -string 0123456789abcdef0123456789abcdef01234567 "$plist"
sign --options runtime
reject --adhoc
