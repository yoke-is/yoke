#!/usr/bin/env bash
# Build Yoke for iPhone as TestFlight gets it (a device, Release, signed for App Store Connect) and
# check the result. Run after `npx tauri ios init` and `scripts/ios-project.sh --app-store`.
#   scripts/ios-testflight-build.sh BUILD_NUMBER              testflight.yml: needs APPLE_API_KEY,
#                                                             APPLE_API_ISSUER and APPLE_API_KEY_PATH
#   scripts/ios-testflight-build.sh BUILD_NUMBER --rehearse   ios.yml, on every pull request: no secret
# With an App Store Connect key, `tauri ios build` archives with Xcode's signing off, signs the
# archived app itself with a certificate it makes up and the project's entitlements file, then has
# Xcode export it, which is where Apple's certificate and profile come in (tauri-cli 2.13.0,
# crates/tauri-cli/src/mobile/ios/build.rs). The export keeps only the entitlements in that first
# signature. --rehearse runs all of it but the export: any key makes the CLI take that path, so it
# makes a throwaway one, and it answers the export itself, so it never asks Apple to sign anything.
set -euo pipefail
usage() { echo "usage: scripts/ios-testflight-build.sh BUILD_NUMBER [--rehearse]" >&2; exit 2; }
build="${1:-}" rehearse=""
[[ "$build" =~ ^[0-9]+$ ]] || usage
case "${2:-}" in
  --rehearse) rehearse=1 ;;
  "") ;;
  *) usage ;;
esac
cd "$(dirname "$0")/.."
fail() { echo "ios-testflight-build: $*" >&2; exit 1; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [ -n "$rehearse" ]; then
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$tmp/AuthKey_REHEARSAL.p8" 2>/dev/null
  export APPLE_API_KEY=REHEARSAL APPLE_API_ISSUER=00000000-0000-0000-0000-000000000000
  export APPLE_API_KEY_PATH="$tmp/AuthKey_REHEARSAL.p8"
  # The CLI finds this xcodebuild first: it passes everything on to Xcode's but the export.
  mkdir "$tmp/bin"
  cat > "$tmp/bin/xcodebuild" <<SHIM
#!/bin/bash
for arg in "\$@"; do
  [ "\$arg" != -exportArchive ] || { touch "$tmp/export-reached"; exit 0; }
done
exec "$(command -v xcodebuild)" "\$@"
SHIM
  chmod +x "$tmp/bin/xcodebuild"
  export PATH="$tmp/bin:$PATH"
fi

# BUILD_NUMBER is the whole CFBundleVersion: App Store Connect takes at most three numbers there, and
# --build-number would append a fourth to the version (0.1.0.N).
npx tauri ios build --target aarch64 --export-method app-store-connect --ci \
  --config "{\"bundle\":{\"iOS\":{\"bundleVersion\":\"$build\"}}}"

out=src-tauri-ios/gen/apple/build
archived=$(find "$out" -path '*.xcarchive/Products/Applications/*.app' -prune | head -1)
entitlements() { codesign -d --entitlements - --xml "$1" 2>/dev/null; }
if [ -n "$rehearse" ]; then
  [ -e "$tmp/export-reached" ] || fail "the Tauri CLI never asked Xcode for the export, so this no longer rehearses what testflight.yml runs"
  app="$archived"
  test -n "$app" || fail "the build left no archived app"
  # ios-check-signing.sh takes an app without entitlements for an unsigned one.
  [ -n "$(entitlements "$app")" ] || fail "the archived app's signature holds no entitlements, so the export would drop them"
  # Entitlements can be read from a broken signature too.
  codesign --verify --deep --strict --verbose=2 "$app" || fail "the archived app's signature is not valid (codesign's reason is above)"
else
  ipa=$(find "$out" -name '*.ipa' | head -1)
  test -n "$ipa" || fail "the build left no .ipa"
  unzip -q "$ipa" -d "$tmp/ipa"
  app=$(ls -d "$tmp"/ipa/Payload/*.app)
fi

version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$app/Info.plist")
[ "$version" = "$build" ] || fail "CFBundleVersion is '$version', expected '$build'"
scripts/ios-check-icon.sh "$app"
# It prints the app's own entitlements when they are wrong. The archived app, as the Tauri CLI
# signed it before the export, tells whether one was lost there or at the export.
scripts/ios-check-signing.sh "$app" production "$build" || {
  if [ -z "$rehearse" ]; then
    echo "the entitlements in the archived app, before the export:"
    entitlements "$archived" | plutil -p - || echo "  none"
  fi
  exit 1
}
