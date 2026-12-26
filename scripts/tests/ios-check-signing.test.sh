#!/usr/bin/env bash
# Tests for scripts/ios-check-signing.sh's Info.plist and signature checks, against fake app
# folders (macOS: needs PlistBuddy and codesign). The settings check after them needs a generated
# Xcode project: a fake xcodebuild that fails stands in, so a production app that passes ends there.
# Run: bash scripts/tests/ios-check-signing.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
unset YOKE_IOS_HTTPS_CALLBACK YOKE_CLERK_ISSUER YOKE_CLERK_CLIENT_ID
pb=/usr/libexec/PlistBuddy
mkdir -p "$tmp/bin"
printf '#!/usr/bin/env bash\nexit 1\n' > "$tmp/bin/xcodebuild"
chmod +x "$tmp/bin/xcodebuild"

failures=0
check() { # name expected-substring actual
  case "$3" in *"$2"*) echo "ok   $1" ;; *) echo "FAIL $1: expected [$2] in [$3]"; failures=$((failures + 1)) ;; esac
}
refute() { # name unexpected-substring actual
  case "$3" in *"$2"*) echo "FAIL $1: [$2] in [$3]"; failures=$((failures + 1)) ;; *) echo "ok   $1" ;; esac
}
# app NAME [PlistBuddy commands…]: a fake .app whose Info.plist holds what the commands add.
app() {
  local dir="$tmp/$1.app"
  shift
  mkdir -p "$dir"
  "$pb" -c "Add :YokeAPNsEnvironment string production" -c "Add :CFBundleVersion string 12" \
    -c "Add :DTPlatformVersion string 26.2" "$@" "$dir/Info.plist" >/dev/null
  echo "$dir"
}
run() { PATH="$tmp/bin:$PATH" bash scripts/ios-check-signing.sh "$@" 2>&1; }
# signed NAME [APS] [DOMAIN [DOMAIN2]]: a production app whose executable is signed ad hoc, with an aps-environment
# entitlement of APS when given (as the Tauri CLI signs the archived app with the entitlements
# file as written), with no signature at all when APS is "unsigned", and with Apple's own certificate
# signature and no entitlements when APS is "apple". Each DOMAIN is an associated domain it is signed
# with beside APS.
signed() {
  local dir
  dir=$(app "$1" -c 'Add :ITSAppUsesNonExemptEncryption bool false' -c 'Add :CFBundleExecutable string Yoke' \
    -c "Add :CFBundleIdentifier string is.yoke.test.$1")
  cp /usr/bin/true "$dir/Yoke"
  [ "${2:-}" = apple ] || codesign --remove-signature "$dir/Yoke"
  case "${2:-}" in
    unsigned | apple) ;;
    "") codesign --force -s - "$dir" 2>/dev/null ;;
    *)
      "$pb" -c "Add :aps-environment string $2" "$tmp/$1.entitlements" >/dev/null
      [ -z "${3:-}" ] || "$pb" -c 'Add :com.apple.developer.associated-domains array' \
        -c "Add :com.apple.developer.associated-domains:0 string $3" "$tmp/$1.entitlements" >/dev/null
      [ -z "${4:-}" ] || "$pb" -c "Add :com.apple.developer.associated-domains:1 string $4" "$tmp/$1.entitlements" >/dev/null
      codesign --force -s - --entitlements "$tmp/$1.entitlements" "$dir" 2>/dev/null
      ;;
  esac
  echo "$dir"
}

check "a production app without the export-compliance key fails" \
  "Info.plist has no ITSAppUsesNonExemptEncryption, expected false" "$(run "$(app none)" production 12)"
check "a production app that says it uses non-exempt encryption fails" \
  "ITSAppUsesNonExemptEncryption is 'true', expected 'false'" \
  "$(run "$(app yes -c 'Add :ITSAppUsesNonExemptEncryption bool true')" production 12)"
out=$(run "$(app no -c 'Add :ITSAppUsesNonExemptEncryption bool false')" production 12)
refute "a production app that says it doesn't passes the key check" "ITSAppUsesNonExemptEncryption" "$out"
check "and goes on to the entitlement check" "xcodebuild couldn't read the Release settings" "$out"
check "a sandbox app needs no export-compliance key" \
  "is sandbox, build 12, built with the iOS 26.2 SDK" "$(run "$(app sim -c 'Set :YokeAPNsEnvironment sandbox')" sandbox 12)"

check "an app built with an older iOS SDK fails" "built with the iOS '18.5' SDK, App Store Connect needs 26 or later" \
  "$(run "$(app old -c 'Set :DTPlatformVersion 18.5')" production 12)"
check "an app that names no SDK fails" "built with the iOS '' SDK" \
  "$(run "$(app nosdk -c 'Delete :DTPlatformVersion')" production 12)"

export YOKE_CLERK_ISSUER=https://clerk.test/ YOKE_CLERK_CLIENT_ID=client-1
dir=$(app clerk -c 'Set :YokeAPNsEnvironment sandbox')
check "an app built without the Clerk issuer it was given fails" "the app was built without YOKE_CLERK_ISSUER" "$(run "$dir" sandbox)"
printf 'x\0https://clerk.test\0' > "$dir/Yoke"
check "and one without the client id" "the app was built without YOKE_CLERK_CLIENT_ID" "$(run "$dir" sandbox)"
printf 'client-1\0' >> "$dir/Yoke"
check "and one with both passes" "is sandbox, built with" "$(run "$dir" sandbox)"
unset YOKE_CLERK_ISSUER YOKE_CLERK_CLIENT_ID

out=$(run "$(signed literal '$(YOKE_APS_ENTITLEMENT)')" production 12)
check "a signed app whose aps-environment Xcode never expanded fails" \
  "the signed app's aps-environment is '\$(YOKE_APS_ENTITLEMENT)', expected 'production'" "$out"
check "and its signature's entitlements are printed" '"aps-environment" => "$(YOKE_APS_ENTITLEMENT)"' "$out"
check "a signed app with the development entitlement fails" \
  "aps-environment is 'development', expected 'production'" "$(run "$(signed dev development)" production 12)"
out=$(run "$(signed prod production)" production 12)
refute "a signed app with the production entitlement passes the signature check" "aps-environment is" "$out"
check "and goes on to the project's settings" "xcodebuild couldn't read the Release settings" "$out"
refute "nor does it need an associated domain in a build that doesn't use one" "associated domain" "$out"
check "a build that ends sign-in on yoke.is fails when signing dropped the domain" \
  "the signed app's associated domain is '', expected 'webcredentials:yoke.is'" \
  "$(YOKE_IOS_HTTPS_CALLBACK=1 run "$(signed nodomain production)" production 12)"
check "and when it kept that one but not the one for message links" \
  "the signed app's second associated domain is '', expected 'applinks:yoke.is'" \
  "$(YOKE_IOS_HTTPS_CALLBACK=1 run "$(signed onedomain production webcredentials:yoke.is)" production 12)"
out=$(YOKE_IOS_HTTPS_CALLBACK=1 run "$(signed domain production webcredentials:yoke.is applinks:yoke.is)" production 12)
refute "and passes with both" "associated domain" "$out"
check "and goes on to the project's settings" "xcodebuild couldn't read the Release settings" "$out"
out=$(run "$(signed unsigned unsigned)" production 12)
refute "an unsigned app has no signature to check" "aps-environment is" "$out"
check "and goes on to the project's settings" "xcodebuild couldn't read the Release settings" "$out"
out=$(run "$(signed adhoc)" production 12)
refute "an ad hoc signature without entitlements, as the linker leaves, isn't checked" "aps-environment is" "$out"
# codesign -dvv prints three Authority lines here: the check must still see them under pipefail.
check "a certificate signature without entitlements fails" \
  "the signed app's aps-environment is '', expected 'production'" "$(run "$(signed apple apple)" production 12)"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
