#!/usr/bin/env bash
# Run after `npx tauri ios init`: merges src-tauri-ios/signing.yml into the Xcode project it
# generated, so a Release device build carries production APNs and every other build the sandbox, and
# puts Yoke's icon in place of the one every project from Tauri starts with.
#   scripts/ios-project.sh [--app-store]
# --app-store, for a build signed for App Store Connect: also writes `production` into the
# entitlements file itself. `tauri ios build` with an App Store Connect key archives with Xcode's
# signing off and then signs the archived app with that file as written (tauri-cli 2.13.0,
# crates/tauri-cli/src/mobile/ios/build.rs), so Xcode never expands $(YOKE_APS_ENTITLEMENT) in it;
# the export keeps only the entitlements in that signature.
# With YOKE_IOS_HTTPS_CALLBACK=1, which the Rust build reads too (src-tauri-ios/src/auth.rs), it also
# merges signing-https-callback.yml, the entitlement for a sign-in that ends on yoke.is and for
# message links that open in the app.
# It writes the sign-in settings it finds in the environment to gen/apple/sign-in.env, since the
# Tauri CLI doesn't pass them on to the Rust build inside Xcode (src-tauri-ios/build.rs reads them).
set -euo pipefail
app_store=""
case "${1:-}" in
  --app-store) app_store=1 ;;
  "") ;;
  *) echo "usage: scripts/ios-project.sh [--app-store]" >&2; exit 2 ;;
esac
apple="$(cd "$(dirname "$0")/.." && pwd)/src-tauri-ios/gen/apple"
spec="$apple/project.yml"
test -f "$spec" || { echo "no $spec: run npx tauri ios init first" >&2; exit 1; }
if ! grep -q '^include:' "$spec"; then
  {
    printf 'include:\n  - ../../signing.yml\n'
    [ "${YOKE_IOS_HTTPS_CALLBACK:-}" != 1 ] || printf '  - ../../signing-https-callback.yml\n'
    cat "$spec"
  } > "$spec.tmp"
  mv "$spec.tmp" "$spec"
fi
# YOKE_IOS_EVENTS_URL is where anonymous usage goes; a build without it shares none. The Mac's setting isn't read.
for name in YOKE_CLERK_ISSUER YOKE_CLERK_CLIENT_ID YOKE_IOS_HTTPS_CALLBACK YOKE_IOS_EVENTS_URL; do
  [ -z "${!name:-}" ] || printf '%s=%s\n' "$name" "${!name}"
done > "$apple/sign-in.env"
# A build made before the file existed doesn't watch it: a newer build.rs makes cargo read it.
touch "$apple/../../build.rs"
icons="$apple/Assets.xcassets/AppIcon.appiconset"
names=$(sed -n 's/.*"filename" *: *"\([^"]*\)".*/\1/p' "$icons/Contents.json")
[ -n "$names" ] || { echo "$icons/Contents.json names no icons" >&2; exit 1; }
for name in $names; do
  cp "$apple/../../icons/ios/$name" "$icons/$name" || { echo "src-tauri-ios/icons/ios has no $name: Tauri's own icon would ship" >&2; exit 1; }
done
command -v xcodegen >/dev/null || { echo "xcodegen is missing: brew install xcodegen" >&2; exit 1; }
(cd "$apple" && xcodegen --quiet)
grep -q 'YOKE_APNS_ENVIRONMENT = production;' "$apple/yoke-ios.xcodeproj/project.pbxproj" &&
  grep -q 'YOKE_APS_ENTITLEMENT' "$apple/yoke-ios_iOS/yoke-ios_iOS.entitlements" ||
  { echo "the generated project lacks the APNs settings from signing.yml" >&2; exit 1; }
domain() { /usr/libexec/PlistBuddy -c "Print :com.apple.developer.associated-domains:$1" "$apple/yoke-ios_iOS/yoke-ios_iOS.entitlements" 2>/dev/null || true; }
domains=$(domain 0; domain 1)
domains=${domains//$'\n'/ }
want=""
[ "${YOKE_IOS_HTTPS_CALLBACK:-}" != 1 ] || want="webcredentials:yoke.is applinks:yoke.is"
[ "$domains" = "$want" ] ||
  { echo "the generated project's associated domains are '$domains', expected '$want': run npx tauri ios init again" >&2; exit 1; }
if [ -n "$app_store" ]; then
  /usr/libexec/PlistBuddy -c 'Set :aps-environment production' "$apple/yoke-ios_iOS/yoke-ios_iOS.entitlements"
fi
