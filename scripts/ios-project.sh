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
  { printf 'include:\n  - ../../signing.yml\n'; cat "$spec"; } > "$spec.tmp"
  mv "$spec.tmp" "$spec"
fi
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
if [ -n "$app_store" ]; then
  /usr/libexec/PlistBuddy -c 'Set :aps-environment production' "$apple/yoke-ios_iOS/yoke-ios_iOS.entitlements"
fi
