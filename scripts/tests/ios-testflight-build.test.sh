#!/usr/bin/env bash
# Tests for scripts/ios-testflight-build.sh, with stand-ins for the Tauri CLI and Xcode in a copy of
# the scripts it needs, and that .github/workflows/ios.yml runs it with no secret in reach (macOS:
# needs PlistBuddy, codesign and openssl).
# Run: bash scripts/tests/ios-testflight-build.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
unset YOKE_IOS_HTTPS_CALLBACK YOKE_CLERK_ISSUER YOKE_CLERK_CLIENT_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH
failures=0
check() { # name expected-substring actual
  case "$3" in *"$2"*) echo "ok   $1" ;; *) echo "FAIL $1: expected [$2] in [$3]"; failures=$((failures + 1)) ;; esac
}
refute() { # name unexpected-substring actual
  case "$3" in *"$2"*) echo "FAIL $1: [$2] in [$3]"; failures=$((failures + 1)) ;; *) echo "ok   $1" ;; esac
}

repo="$tmp/repo" bin="$tmp/bin"
mkdir -p "$repo/scripts" "$bin"
cp scripts/ios-testflight-build.sh scripts/ios-check-signing.sh "$repo/scripts/"
printf '#!/bin/sh\nexit 0\n' > "$repo/scripts/ios-check-icon.sh"
chmod +x "$repo/scripts/ios-check-icon.sh"
export LOG="$tmp/log" ENT="$tmp/signed.entitlements"

# Xcode: notes each call. An export leaves the .ipa, holding the app as archived.
cat > "$bin/xcodebuild" <<'X'
#!/bin/bash
echo "xcodebuild $*" >> "$LOG"
case "$*" in
  *-showBuildSettings*) printf '    CODE_SIGN_ENTITLEMENTS = app.entitlements\n    YOKE_APS_ENTITLEMENT = production\n' ;;
  *-exportArchive*)
    cd src-tauri-ios/gen/apple/build && mkdir -p Payload && cp -R yoke.xcarchive/Products/Applications/Yoke.app Payload/ && zip -qr Yoke.ipa Payload ;;
esac
X
# The Tauri CLI: archives an app, signs it with $ENT (not at all when that is missing) and exports
# it, unless $NO_EXPORT. With $ALTERED it changes the app after signing. It notes the key it
# was given, and whether that is a private key.
cat > "$bin/npx" <<'X'
#!/bin/bash
echo "npx $*" >> "$LOG"
openssl pkey -in "$APPLE_API_KEY_PATH" -noout 2>/dev/null && real=valid || real=invalid
echo "key $APPLE_API_KEY $real $APPLE_API_KEY_PATH" >> "$LOG"
app=src-tauri-ios/gen/apple/build/yoke.xcarchive/Products/Applications/Yoke.app
mkdir -p "$app"
number=$(sed -n 's/.*"bundleVersion":"\([0-9]*\)".*/\1/p' <<<"$*")
/usr/libexec/PlistBuddy -c "Add :YokeAPNsEnvironment string production" -c "Add :CFBundleVersion string ${WRONG_BUILD:-$number}" \
  -c "Add :DTPlatformVersion string 26.2" -c "Add :ITSAppUsesNonExemptEncryption bool false" \
  -c "Add :CFBundleExecutable string Yoke" -c "Add :CFBundleIdentifier string is.yoke.test" "$app/Info.plist" >/dev/null
cp /usr/bin/true "$app/Yoke" && codesign --remove-signature "$app/Yoke"
[ ! -e "$ENT" ] || codesign --force -s - --entitlements "$ENT" "$app" 2>/dev/null
[ -z "${ALTERED:-}" ] || /usr/libexec/PlistBuddy -c "Add :AddedAfterSigning bool true" "$app/Info.plist"
xcodebuild archive
[ -n "${NO_EXPORT:-}" ] || xcodebuild -exportArchive -authenticationKeyID "$APPLE_API_KEY"
X
chmod +x "$bin/npx" "$bin/xcodebuild"

entitle() { rm -f "$ENT"; /usr/libexec/PlistBuddy -c "Add :aps-environment string $1" "$ENT" >/dev/null; }
run() {
  rm -rf "$repo/src-tauri-ios" "$LOG"
  mkdir -p "$repo/src-tauri-ios/gen/apple/build"
  /usr/libexec/PlistBuddy -c "Add :aps-environment string production" "$repo/src-tauri-ios/gen/apple/app.entitlements" >/dev/null
  PATH="$bin:$PATH" bash "$repo/scripts/ios-testflight-build.sh" "$@" 2>&1
  echo "exit $?"
}

entitle production
out=$(run 57 --rehearse)
check "a rehearsal passes with the production entitlement" "is production, build 57" "$out"
check "and exits 0" "exit 0" "$out"
log=$(cat "$LOG")
check "it runs TestFlight's own build" "npx tauri ios build --target aarch64 --export-method app-store-connect" "$log"
check "with a throwaway key" "key REHEARSAL valid" "$log"
check "it hands the rest on to Xcode" "xcodebuild archive" "$log"
refute "but never the export, which asks Apple to sign" "xcodebuild -exportArchive" "$log"
[ ! -e "$(sed -n 's/^key .* //p' <<<"$log")" ] && echo "ok   the key is gone afterwards" || { echo "FAIL the key was left behind"; failures=$((failures + 1)); }

entitle '$(YOKE_APS_ENTITLEMENT)'
out=$(run 57 --rehearse)
check "a rehearsal fails when signing leaves the entitlement unexpanded" "aps-environment is '\$(YOKE_APS_ENTITLEMENT)', expected 'production'" "$out"
check "and exits 1" "exit 1" "$out"
rm -f "$ENT"
out=$(run 57 --rehearse)
check "a rehearsal fails when signing leaves no entitlements" "signature holds no entitlements" "$out"
check "and exits 1" "exit 1" "$out"
entitle production
out=$(ALTERED=1 run 57 --rehearse)
check "a rehearsal fails when the signature is not valid, though its entitlements still read" "signature is not valid" "$out"
check "and exits 1" "exit 1" "$out"
out=$(NO_EXPORT=1 run 57 --rehearse)
check "a rehearsal fails when the CLI no longer goes on to the export" "never asked Xcode for the export" "$out"
check "a wrong build number fails" "CFBundleVersion is '1.0.57', expected '57'" "$(WRONG_BUILD=1.0.57 run 57 --rehearse)"

openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$tmp/key.p8" 2>/dev/null
real() { APPLE_API_KEY=KEYID APPLE_API_ISSUER=issuer APPLE_API_KEY_PATH="$tmp/key.p8" run "$@"; }
out=$(real 58)
check "a TestFlight build passes" "is production, build 58" "$out"
check "with the key it was given" "key KEYID valid $tmp/key.p8" "$(cat "$LOG")"
check "and really exports" "xcodebuild -exportArchive -authenticationKeyID KEYID" "$(cat "$LOG")"
entitle development
check "a TestFlight build that fails also shows the archived app's entitlements" "before the export:" "$(real 58)"
check "a build number is required" "usage:" "$(run --rehearse)"

# The rehearsal runs a pull request's own code, so nothing secret may be in reach of it.
workflow=$(sed -e 's/^[[:space:]]*#.*$//' -e 's/[[:space:]]#.*$//' .github/workflows/ios.yml)
check "ios.yml rehearses the signed build" 'scripts/ios-testflight-build.sh "$GITHUB_RUN_NUMBER" --rehearse' "$workflow"
check "on every pull request" "  pull_request:" "$workflow"
refute "never as pull_request_target or workflow_run, which give a fork's code the repo's secrets" "pull_request_target" "$workflow"
refute "nor workflow_run" "workflow_run" "$workflow"
refute "it reads no secret" "secrets" "$workflow"
refute "and uses no environment" "environment:" "$workflow"
check "its token only reads" "contents: read" "$workflow"
refute "and can write nothing" ": write" "$workflow"
check "testflight.yml builds with the same script" 'scripts/ios-testflight-build.sh "$build"' "$(cat .github/workflows/testflight.yml)"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
