#!/usr/bin/env bash
# Check a built Yoke for iPhone carries the APNs environment and build number its kind needs.
#   scripts/ios-check-signing.sh APP sandbox|production [BUILD_NUMBER]
# For production it also checks the aps-environment entitlement signing would use.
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
  # Uses only standard encryption (TLS, XChaCha20-Poly1305): exempt, so App Store Connect asks
  # nothing about export compliance at upload.
  got=$(read_key ITSAppUsesNonExemptEncryption "$plist")
  [ -n "$got" ] || fail "Info.plist has no ITSAppUsesNonExemptEncryption, expected false"
  [ "$got" = false ] || fail "ITSAppUsesNonExemptEncryption is '$got', expected 'false'"
  # An unsigned app embeds no entitlements, so read what signing would use: the Release
  # configuration's entitlements file and the setting it names, as Xcode resolves them for a device.
  repo="$(cd "$(dirname "$0")/.." && pwd)"
  settings=$(xcodebuild -project "$repo/src-tauri-ios/gen/apple/yoke-ios.xcodeproj" -target yoke-ios_iOS \
    -configuration release -sdk iphoneos -showBuildSettings) || fail "xcodebuild couldn't read the Release settings (above)"
  setting() { awk -v k="$1" '$1 == k && $2 == "=" { sub(/^[^=]*= /, ""); print; exit }' <<<"$settings"; }
  ent_file="$repo/src-tauri-ios/gen/apple/$(setting CODE_SIGN_ENTITLEMENTS)"
  [ "$(read_key aps-environment "$ent_file")" = '$(YOKE_APS_ENTITLEMENT)' ] ||
    fail "$ent_file doesn't take aps-environment from YOKE_APS_ENTITLEMENT"
  ent=$(setting YOKE_APS_ENTITLEMENT)
  [ "$ent" = production ] || fail "a Release device build's aps-environment would be '$ent', expected 'production'"
fi
echo "ios-check-signing: $app is $want${build:+, build $build}"
