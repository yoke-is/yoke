#!/usr/bin/env bash
# Check a built Yoke for iPhone carries the APNs environment and build number its kind needs, and was
# built with an iOS SDK App Store Connect takes (scripts/ios-xcode.sh selects the Xcode it comes from).
#   scripts/ios-check-signing.sh APP sandbox|production [BUILD_NUMBER]
# For production it also checks the aps-environment entitlement: in the signature of a signed app,
# and in the settings signing would use. With YOKE_IOS_HTTPS_CALLBACK=1 a signed app must also hold
# the associated domain its sign-in ends on (without it no sign-in on iOS 17.4 or newer finishes)
# and the one that opens message links in the app.
# With YOKE_CLERK_ISSUER and YOKE_CLERK_CLIENT_ID set, the app must have both compiled in: without
# them it opens but says sign-in isn't set up.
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
sdk=$(read_key DTPlatformVersion "$plist")
[ "${sdk%%.*}" -ge 26 ] 2>/dev/null || fail "the app was built with the iOS '$sdk' SDK, App Store Connect needs 26 or later"
for name in YOKE_CLERK_ISSUER YOKE_CLERK_CLIENT_ID; do
  value="${!name:-}"
  [ -z "$value" ] || LC_ALL=C grep -raqF -- "${value%/}" "$app" || fail "the app was built without $name, so nobody could sign in"
done
if [ "$want" = production ]; then
  # Uses only standard encryption (TLS, XChaCha20-Poly1305): exempt, so App Store Connect asks
  # nothing about export compliance at upload.
  got=$(read_key ITSAppUsesNonExemptEncryption "$plist")
  [ -n "$got" ] || fail "Info.plist has no ITSAppUsesNonExemptEncryption, expected false"
  [ "$got" = false ] || fail "ITSAppUsesNonExemptEncryption is '$got', expected 'false'"
  # A signed app: the entitlements in its signature are what App Store Connect and the phone read.
  # One signed with a certificate, or whose signature holds entitlements: an unsigned build's
  # executable can still carry the linker's ad hoc signature, which has neither.
  # The signature's details are read whole before grep: under pipefail, grep -q stopping at the
  # first Authority line kills codesign with SIGPIPE on the next, and the pipeline reads as no match.
  ents=$(codesign -d --entitlements - --xml "$app" 2>/dev/null || true)
  info=$(codesign -dvv "$app" 2>&1 || true)
  if [ -n "$ents" ] || grep -q '^Authority=' <<<"$info"; then
    aps=$(plutil -extract aps-environment raw -o - - <<<"$ents" 2>/dev/null || true)
    if [ "$aps" != production ]; then
      echo "ios-check-signing: the entitlements in $app's signature:" >&2
      plutil -p - <<<"$ents" >&2 2>/dev/null || echo "  none" >&2
      fail "the signed app's aps-environment is '$aps', expected 'production'"
    fi
    if [ "${YOKE_IOS_HTTPS_CALLBACK:-}" = 1 ]; then
      domain=$(plutil -extract 'com\.apple\.developer\.associated-domains.0' raw -o - - <<<"$ents" 2>/dev/null || true)
      [ "$domain" = webcredentials:yoke.is ] ||
        fail "the signed app's associated domain is '$domain', expected 'webcredentials:yoke.is'"
      domain=$(plutil -extract 'com\.apple\.developer\.associated-domains.1' raw -o - - <<<"$ents" 2>/dev/null || true)
      [ "$domain" = applinks:yoke.is ] ||
        fail "the signed app's second associated domain is '$domain', expected 'applinks:yoke.is'"
    fi
  fi
  # An unsigned app embeds no entitlements, so read what signing would use: the Release
  # configuration's entitlements file and the setting it names, as Xcode resolves them for a device.
  repo="$(cd "$(dirname "$0")/.." && pwd)"
  settings=$(xcodebuild -project "$repo/src-tauri-ios/gen/apple/yoke-ios.xcodeproj" -target yoke-ios_iOS \
    -configuration release -sdk iphoneos -showBuildSettings) || fail "xcodebuild couldn't read the Release settings (above)"
  setting() { awk -v k="$1" '$1 == k && $2 == "=" { sub(/^[^=]*= /, ""); print; exit }' <<<"$settings"; }
  ent_file="$repo/src-tauri-ios/gen/apple/$(setting CODE_SIGN_ENTITLEMENTS)"
  # As signing.yml writes it, or as `scripts/ios-project.sh --app-store` resolves it.
  case "$(read_key aps-environment "$ent_file")" in
    '$(YOKE_APS_ENTITLEMENT)' | production) ;;
    *) fail "$ent_file doesn't take aps-environment from YOKE_APS_ENTITLEMENT" ;;
  esac
  ent=$(setting YOKE_APS_ENTITLEMENT)
  [ "$ent" = production ] || fail "a Release device build's aps-environment would be '$ent', expected 'production'"
fi
echo "ios-check-signing: $app is $want${build:+, build $build}, built with the iOS $sdk SDK"
