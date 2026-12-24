#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export LC_ALL=C

fail() {
    echo "$1" >&2
    exit 1
}

version="$(plutil -extract version raw ../agh-plugin/package.json)"
filename="SkyPilot-companion-$version-darwin-arm64.tar.gz"
if [[ $# == 1 && "$1" == --local ]]; then
    # Rehearse with the ad hoc app already staged by bundle-companion.sh.
    source_dir=build/companion
    output=build/companion-local
    identity='"teamId":null,"hostTeamId":null,"localOnly":true'
elif [[ $# == 1 && ( "$1" == --adhoc || "$1" == --owner ) ]]; then
    ./scripts/bundle-companion.sh "$1"
    source_dir=build/companion-${1#--}
    output="$source_dir"
elif [[ $# == 2 && "$1" == --release && "$2" == --submit-notarization ]]; then
    : "${DEVELOPER_ID_CERT:?Set the Developer ID Application signing identity}"
    [[ "$DEVELOPER_ID_CERT" != - ]] || fail 'A Developer ID Application identity is required.'
    : "${NOTARY_KEYCHAIN_PROFILE:?Set the notarytool keychain profile}"
    [[ "${SKYPILOT_TEAM_ID:-}" =~ ^[A-Z0-9]{10}$ ]] || fail 'Set the approved SKYPILOT_TEAM_ID.'
    [[ "${AGH_TEAM_ID:-}" =~ ^[A-Z0-9]{10}$ ]] || fail 'Set the approved AGH_TEAM_ID.'
    ./scripts/bundle-companion.sh --release
    source_dir=build/companion-release
    output="$source_dir"
    identity="\"teamId\":\"$SKYPILOT_TEAM_ID\",\"hostTeamId\":\"$AGH_TEAM_ID\""
else
    fail 'Usage: package-companion.sh --local | --owner | --adhoc | --release --submit-notarization'
fi

app="$source_dir/SkyPilot.app"
contents="$app/Contents"
plist="$contents/Info.plist"
directories=("$app" "$contents" "$contents/"{MacOS,Resources,_CodeSignature})
files=("$contents/"{Info.plist,PkgInfo,MacOS/SkyPilot,_CodeSignature/CodeResources}
       "$contents/Resources/"{BlossomOrb.metal,DockMotionBlur.metal,LICENSE,SkyPilot.icns})
check_contents() {
    diff -u <(printf '%s\n' "${directories[@]}" "${files[@]}" | sort) \
            <(find "$app" -print | sort)
    for file in "${files[@]}"; do
        [[ -f "$file" && ! -L "$file" && "$(stat -f %l "$file")" == 1 ]] || fail "Expected a regular file at $file."
    done
}
check_contents
[[ "$(plutil -extract CFBundleIdentifier raw "$plist")" == com.agnesai.skypilot.companion ]] || fail 'Wrong bundle ID.'
[[ "$(plutil -extract CFBundleShortVersionString raw "$plist")" == "$version" ]] || fail 'Wrong bundle version.'
[[ "$(plutil -extract CFBundleExecutable raw "$plist")" == SkyPilot && -x "$contents/MacOS/SkyPilot" ]] || fail 'Expected an executable SkyPilot.'
[[ "$(lipo -archs "$contents/MacOS/SkyPilot")" == arm64 ]] || fail 'Expected an arm64 executable.'
signature="$(codesign -dvvv "$app" 2>&1)"
grep -Eq '^CodeDirectory .*flags=.*[(,]runtime[,)]' <<< "$signature" || fail 'Hardened runtime required.'
requirement='identifier "com.agnesai.skypilot.companion"'
if [[ "$1" == --release ]]; then
    requirement+=' and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists'
    requirement+=" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$SKYPILOT_TEAM_ID\""
    grep -Fxq "TeamIdentifier=$SKYPILOT_TEAM_ID" <<< "$signature" || fail 'Unexpected signing team.'
    grep -q '^Timestamp=' <<< "$signature" || fail 'Secure timestamp required.'
    [[ "$(plutil -extract SkyPilotAGHHostTeamID raw "$plist")" == "$AGH_TEAM_ID" ]] || fail 'Unexpected host team.'
    if plutil -type SkyPilotAGHHostCDHash "$plist" &>/dev/null; then fail 'Local host pin in release.'; fi
elif [[ "$1" == --adhoc || "$1" == --owner ]]; then
    grep -Fxq 'Signature=adhoc' <<< "$signature" || fail 'Expected ad hoc signing.'
    for field in SkyPilotAGHHostCDHash SkyPilotAGHHostTeamID; do
        if plutil -type "$field" "$plist" &>/dev/null; then fail 'Mixed host identities.'; fi
    done
    hash="$(sed -n 's/^CDHash=//p' <<< "$signature")"
    [[ "$hash" =~ ^[a-f0-9]{40}$ ]] || fail 'Missing code directory hash.'
    if [[ "$1" == --owner ]]; then
        [[ "$(plutil -extract SkyPilotAGHHostPolicy raw "$plist")" == device-owner-v1 ]] || fail 'Unexpected enrollment policy.'
        if plutil -type SkyPilotAGHApprovalKey "$plist" &>/dev/null; then fail 'Mixed host identities.'; fi
        identity="\"signing\":\"adhoc-owner\",\"cdHash\":\"$hash\",\"hostPolicy\":\"device-owner-v1\""
    else
        key="$(plutil -extract SkyPilotAGHApprovalKey raw "$plist")"
        [[ "$key" =~ ^[A-Za-z0-9+/]{43}=$ ]] || fail 'Invalid host approval key.'
        if plutil -type SkyPilotAGHHostPolicy "$plist" &>/dev/null; then fail 'Mixed host identities.'; fi
        identity="\"signing\":\"adhoc\",\"cdHash\":\"$hash\",\"hostKey\":\"$key\""
    fi
else
    grep -Fxq 'Signature=adhoc' <<< "$signature" || fail 'Local rehearsal requires ad hoc signing.'
    [[ "$(plutil -extract SkyPilotAGHHostCDHash raw "$plist")" =~ ^[a-f0-9]{40}$ ]] || fail 'Missing local host pin.'
    if plutil -type SkyPilotAGHHostTeamID "$plist" &>/dev/null; then fail 'Release host pin in local bundle.'; fi
fi
codesign --verify --strict --deep -R="$requirement" "$app"

mkdir -p "$output"
stage="$(mktemp -d "$output/.package.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
if [[ "$1" == --release ]]; then
    ditto -c -k --keepParent "$app" "$stage/SkyPilot.zip"
    xcrun notarytool submit "$stage/SkyPilot.zip" --keychain-profile "$NOTARY_KEYCHAIN_PROFILE" \
        --wait --output-format json > "$stage/notary.json"
    [[ "$(plutil -extract status raw "$stage/notary.json")" == Accepted ]] || fail 'Notarization was not accepted.'
    xcrun stapler staple "$app"
    xcrun stapler validate "$app"
    files+=("$contents/CodeResources")
    check_contents
    codesign --verify --strict --deep -R="$requirement" "$app"
    spctl --assess --type execute --verbose=4 "$app"
fi

archive="$stage/$filename"
COPYFILE_DISABLE=1 /usr/bin/tar -czf "$archive" --format ustar --no-xattrs --no-mac-metadata \
    --uid 0 --gid 0 --uname root --gname wheel -C "$source_dir" SkyPilot.app
/usr/bin/tar -xzf "$archive" -C "$stage"
diff -r "$app" "$stage/SkyPilot.app"
codesign --verify --strict --deep -R="$requirement" "$stage/SkyPilot.app"
if [[ "$1" == --release ]]; then
    xcrun stapler validate "$stage/SkyPilot.app"
fi
size="$(stat -f %z "$archive")"
sha256="$(shasum -a 256 "$archive" | cut -d ' ' -f1)"
cat > "$stage/companion.json" <<EOF
{
  "version":"$version","platform":"darwin","arch":"arm64",
  "url":"https://github.com/yuzigewmy/skypilot/releases/download/v$version/$filename",
  "size":$size,"sha256":"$sha256",
  $identity
}
EOF
mv "$archive" "$stage/companion.json" "$output/"
echo "Staged $output/$filename and $output/companion.json"
