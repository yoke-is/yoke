#!/usr/bin/env bash
# Run after `npx tauri ios init`: merges src-tauri-ios/signing.yml into the Xcode project it
# generated, so a Release device build carries production APNs and every other build the sandbox.
#   scripts/ios-project.sh
set -euo pipefail
apple="$(cd "$(dirname "$0")/.." && pwd)/src-tauri-ios/gen/apple"
spec="$apple/project.yml"
test -f "$spec" || { echo "no $spec: run npx tauri ios init first" >&2; exit 1; }
if ! grep -q '^include:' "$spec"; then
  { printf 'include:\n  - ../../signing.yml\n'; cat "$spec"; } > "$spec.tmp"
  mv "$spec.tmp" "$spec"
fi
command -v xcodegen >/dev/null || { echo "xcodegen is missing: brew install xcodegen" >&2; exit 1; }
(cd "$apple" && xcodegen --quiet)
grep -q 'YOKE_APNS_ENVIRONMENT = production;' "$apple/yoke-ios.xcodeproj/project.pbxproj" &&
  grep -q 'YOKE_APS_ENTITLEMENT' "$apple/yoke-ios_iOS/yoke-ios_iOS.entitlements" ||
  { echo "the generated project lacks the APNs settings from signing.yml" >&2; exit 1; }
