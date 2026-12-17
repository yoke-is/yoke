#!/usr/bin/env bash
# Check a built Yoke for iPhone carries the APNs environment and build number its kind needs.
#   scripts/ios-check-signing.sh APP sandbox|production [BUILD_NUMBER]
# For production it also checks the entitlements Xcode prepared for signing (the .xcent beside the
# build's intermediates), since an unsigned app embeds none.
set -euo pipefail
app="$1" want="$2" build="${3:-}"
plist="$app/Info.plist"
read_key() { /usr/libexec/PlistBuddy -c "Print :$1" "$2" 2>/dev/null || true; }
fail() { echo "ios-check-signing: $*" >&2; exit 1; }

got=$(read_key YokeAPNsEnvironment "$plist")
[ "$got" = "$want" ] || fail "YokeAPNsEnvironment is '$got', expected '$want'"
if [ -n "$build" ]; then
  version=$(read_key CFBundleVersion "$plist")
  [ "${version##*.}" = "$build" ] || fail "CFBundleVersion is '$version', expected it to end in .$build"
fi
if [ "$want" = production ]; then
  repo="$(cd "$(dirname "$0")/.." && pwd)"
  xcents=$(find "$repo/src-tauri-ios/gen/apple" "$HOME"/Library/Developer/Xcode/DerivedData/yoke-ios-* -name '*.xcent' 2>/dev/null || true)
  xcent=$(grep -i 'release-iphoneos' <<<"$xcents" | head -1 || true)
  [ -n "$xcent" ] || fail "no release-iphoneos .xcent in gen/apple or yoke-ios's DerivedData; found: ${xcents:-none}"
  ent=$(read_key aps-environment "$xcent")
  [ "$ent" = production ] || fail "aps-environment in $xcent is '$ent', expected 'production'"
fi
echo "ios-check-signing: $app is $want${build:+, build $build}"
