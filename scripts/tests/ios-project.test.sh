#!/usr/bin/env bash
# Tests for scripts/ios-project.sh, against a copy of it in a scratch repo whose xcodegen is a
# stand-in that writes what the real one makes of signing.yml (macOS: needs PlistBuddy).
# Run: bash scripts/tests/ios-project.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
unset YOKE_IOS_HTTPS_CALLBACK YOKE_CLERK_ISSUER YOKE_CLERK_CLIENT_ID
pb=/usr/libexec/PlistBuddy
mkdir -p "$tmp/bin" "$tmp/repo/scripts"
cp scripts/ios-project.sh "$tmp/repo/scripts/"
cat > "$tmp/bin/xcodegen" <<'EOF'
#!/usr/bin/env bash
echo ran >> "$XCODEGEN_LOG"
mkdir -p yoke-ios.xcodeproj yoke-ios_iOS
echo 'YOKE_APNS_ENVIRONMENT = production;' > yoke-ios.xcodeproj/project.pbxproj
rm -f yoke-ios_iOS/yoke-ios_iOS.entitlements
/usr/libexec/PlistBuddy -c 'Add :aps-environment string $(YOKE_APS_ENTITLEMENT)' yoke-ios_iOS/yoke-ios_iOS.entitlements >/dev/null
if grep -q signing-https-callback.yml project.yml; then
  /usr/libexec/PlistBuddy -c 'Add :com.apple.developer.associated-domains array' \
    -c 'Add :com.apple.developer.associated-domains:0 string webcredentials:yoke.is' yoke-ios_iOS/yoke-ios_iOS.entitlements >/dev/null
fi
EOF
chmod +x "$tmp/bin/xcodegen"
export XCODEGEN_LOG="$tmp/xcodegen.log"

failures=0
check() { # name expected actual
  if [ "$3" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failures=$((failures + 1)); fi
}
apple="$tmp/repo/src-tauri-ios/gen/apple"
# fresh: a project as `tauri ios init` leaves it, then this script run with the given arguments.
fresh() {
  rm -rf "$tmp/repo/src-tauri-ios" "$XCODEGEN_LOG"
  mkdir -p "$apple"
  echo 'name: yoke-ios' > "$apple/project.yml"
  touch -t 202001010000 "$apple/../../build.rs"
  PATH="$tmp/bin:$PATH" bash "$tmp/repo/scripts/ios-project.sh" "$@" 2>&1
}
aps() { "$pb" -c 'Print :aps-environment' "$apple/yoke-ios_iOS/yoke-ios_iOS.entitlements" 2>&1; }

domain() { "$pb" -c 'Print :com.apple.developer.associated-domains:0' "$apple/yoke-ios_iOS/yoke-ios_iOS.entitlements" 2>/dev/null; }
again() { PATH="$tmp/bin:$PATH" bash "$tmp/repo/scripts/ios-project.sh" 2>&1; }

fresh >/dev/null
check "the stand-in xcodegen ran" ran "$(cat "$XCODEGEN_LOG")"
check "a project for every build keeps the setting Xcode expands" '$(YOKE_APS_ENTITLEMENT)' "$(aps)"
check "signing.yml is included in the spec" "include:" "$(head -1 "$apple/project.yml")"
fresh --app-store >/dev/null
check "a project for App Store Connect has production written in the file" production "$(aps)"
check "a build that ends sign-in at the app's scheme claims no domain" "" "$(domain)"
YOKE_IOS_HTTPS_CALLBACK=1 fresh --app-store >/dev/null
check "one that ends it on yoke.is claims that domain" webcredentials:yoke.is "$(domain)"
check "and keeps the production APNs entitlement" production "$(aps)"
check "a project made for the domain is refused for a build without it" \
  "the generated project's associated domain is 'webcredentials:yoke.is', expected '': run npx tauri ios init again" "$(again)"
YOKE_CLERK_ISSUER=https://clerk.test YOKE_CLERK_CLIENT_ID=client-1 YOKE_IOS_HTTPS_CALLBACK=1 fresh >/dev/null
check "the sign-in settings are left for the Rust build inside Xcode" \
  "YOKE_CLERK_ISSUER=https://clerk.test YOKE_CLERK_CLIENT_ID=client-1 YOKE_IOS_HTTPS_CALLBACK=1" \
  "$(paste -sd ' ' "$apple/sign-in.env")"
check "and cargo sees build.rs as changed, so it reads them" yes \
  "$([ "$apple/../../build.rs" -nt scripts/ios-project.sh ] && echo yes)"
fresh >/dev/null
check "and none when there are none" "" "$(cat "$apple/sign-in.env")"
check "and one made without it for a build that needs it" \
  "the generated project's associated domain is '', expected 'webcredentials:yoke.is': run npx tauri ios init again" \
  "$(YOKE_IOS_HTTPS_CALLBACK=1 again)"
out=$(fresh --app-stor)
check "an unknown argument is refused" "usage: scripts/ios-project.sh [--app-store]" "$out"
check "before anything is generated" "" "$(cat "$XCODEGEN_LOG" 2>/dev/null)"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
