#!/usr/bin/env bash
# Tests for scripts/notary.sh (which credentials it picks) and the notarytool upload shim.
# Both run against a fake xcrun that prints its arguments. Run: bash scripts/tests/notary.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
printf '#!/usr/bin/env bash\necho "$*"\n' > "$tmp/fake-xcrun"
chmod +x "$tmp/fake-xcrun"
touch "$tmp/AuthKey_K.p8"

failures=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failures=$((failures + 1)); fi
}
# notary VAR=… -- ARGS…: notary.sh with only those variables set; prints its stdout, or
# "error" when it fails.
notary() {
  local vars=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do vars+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  env -i PATH="$PATH" NOTARY_XCRUN="$tmp/fake-xcrun" ${vars[@]+"${vars[@]}"} bash scripts/notary.sh "$@" 2>/dev/null || echo error
}

API=(APPLE_API_KEY=K APPLE_API_ISSUER=I "APPLE_API_KEY_PATH=$tmp/AuthKey_K.p8")
AID=(APPLE_ID=a@example.com APPLE_PASSWORD=pw APPLE_TEAM_ID=T)

check "nothing set is an error" error "$(notary --)"
check "keychain profile" "profile" "$(notary NOTARY_PROFILE=yoke-notary -- route)"
check "profile wins over the others" "profile" "$(notary NOTARY_PROFILE=p "${API[@]}" "${AID[@]}" -- route)"
check "API key" "api-key" "$(notary "${API[@]}" -- route)"
check "Apple ID" "apple-id" "$(notary "${AID[@]}" -- route)"
check "API key wins over Apple ID" "api-key" "$(notary "${API[@]}" "${AID[@]}" -- route)"
check "empty values count as unset" "apple-id" "$(notary APPLE_API_KEY= APPLE_API_ISSUER= APPLE_API_KEY_PATH= "${AID[@]}" -- route)"
check "a partial API key is an error, not a fallthrough" error "$(notary APPLE_API_KEY=K "${AID[@]}" -- route)"
check "a partial Apple ID is an error" error "$(notary APPLE_ID=a APPLE_PASSWORD=pw -- route)"
check "a partial Apple ID next to a complete API key is an error" error "$(notary "${API[@]}" APPLE_ID=a -- route)"
check "no notarytool arguments is a usage error" "usage" "$(env -i PATH="$PATH" NOTARY_PROFILE=p bash scripts/notary.sh >/dev/null 2>&1; [ $? = 2 ] && echo usage)"
check "a missing .p8 file is an error" error "$(notary APPLE_API_KEY=K APPLE_API_ISSUER=I APPLE_API_KEY_PATH="$tmp/none.p8" -- route)"

check "profile args" "notarytool history --keychain-profile p" "$(notary NOTARY_PROFILE=p -- history)"
check "API key args, submit without S3 acceleration" "notarytool submit x.dmg --wait --no-s3-acceleration --key $tmp/AuthKey_K.p8 --key-id K --issuer I" "$(notary "${API[@]}" -- submit x.dmg --wait)"
check "a caller's acceleration choice is kept" "notarytool submit x.dmg --s3-acceleration --keychain-profile p" "$(notary NOTARY_PROFILE=p -- submit x.dmg --s3-acceleration)"
check "Apple ID args" "notarytool log 1 --apple-id a@example.com --password pw --team-id T" "$(notary "${AID[@]}" -- log 1)"

shim() { NOTARY_SHIM_REAL_XCRUN="$tmp/fake-xcrun" scripts/ci/notary-shim/xcrun "$@"; }
check "shim adds --no-s3-acceleration to submit" "notarytool submit a.zip --wait --no-s3-acceleration" "$(shim notarytool submit a.zip --wait)"
check "shim leaves a caller's choice alone" "notarytool submit a.zip --s3-acceleration" "$(shim notarytool submit a.zip --s3-acceleration)"
check "shim passes history through" "notarytool history" "$(shim notarytool history)"
check "shim passes other tools through" "--find clang" "$(shim --find clang)"

# verify-bundle.sh's argument handling needs no signed bundle.
usage_exit() { scripts/verify-bundle.sh "$@" >/dev/null 2>&1; echo $?; }
check "verify: --team without a value is a usage error" 2 "$(usage_exit "$tmp" --team)"
check "verify: no app is a usage error" 2 "$(usage_exit --team T)"
check "verify: an unknown option is a usage error" 2 "$(usage_exit --team T "$tmp" --bogus)"

# The release workflow's preflight, with only the secrets a workflow step would have.
preflight() { # VAR=… : prints the GITHUB_ENV it wrote, or "error"
  local envf="$tmp/github_env" run="$tmp/runner"
  rm -rf "$envf" "$run"; mkdir -p "$run"
  env -i PATH="$PATH" GITHUB_ENV="$envf" RUNNER_TEMP="$run" GITHUB_REF=refs/heads/main \
    APPLE_CERTIFICATE=c APPLE_CERTIFICATE_PASSWORD=p "APPLE_SIGNING_IDENTITY=Developer ID Application: A B (TEAM123456)" \
    TAURI_SIGNING_PRIVATE_KEY=k TAURI_SIGNING_PRIVATE_KEY_PASSWORD=kp \
    "$@" bash scripts/ci/release-preflight.sh >"$tmp/out" 2>&1 || { echo "error: $(grep -o '::error::.*' "$tmp/out" | head -1)"; return; }
  sed "s|$run|RUN|" "$envf" | tr '\n' ' '
}
check "preflight: API key from the secrets alone" \
  "TEAM=TEAM123456 APPLE_API_KEY_PATH=RUN/private_keys/AuthKey_K.p8 NOTARY_ROUTE=api-key " \
  "$(preflight APPLE_API_KEY=K APPLE_API_ISSUER=I APPLE_API_KEY_P8=keydata)"
check "preflight: Apple ID" "TEAM=TEAM123456 NOTARY_ROUTE=apple-id " "$(preflight "${AID[@]}")"
check "preflight: no route is an error" "error: ::error::no complete notarization route (see scripts/notary.sh)" "$(preflight)"
check "preflight: a key without its .p8 contents fails, for that reason" \
  "error: ::error::no complete notarization route (see scripts/notary.sh) | notary: incomplete App Store Connect key" \
  "$(preflight APPLE_API_KEY=K APPLE_API_ISSUER=I "${AID[@]}") | $(grep -o 'notary: incomplete App Store Connect key' "$tmp/out")"
check "preflight: the .p8 is written, readable only by its owner" "keydata -rw-------" \
  "$(preflight APPLE_API_KEY=K APPLE_API_ISSUER=I APPLE_API_KEY_P8=keydata >/dev/null; f="$tmp/runner/private_keys/AuthKey_K.p8"; echo "$(cat "$f") $(ls -l "$f" | cut -c1-10)")"
version="$(node -p 'require("./src-tauri/tauri.conf.json").version')"
check "preflight: a tag matching the version" "TEAM=TEAM123456 NOTARY_ROUTE=apple-id " \
  "$(preflight "${AID[@]}" GITHUB_REF="refs/tags/v$version" GITHUB_REF_NAME="v$version")"
check "preflight: a tag not matching the version is an error" "error: ::error::tag v999.0.0 does not match version $version in tauri.conf.json" \
  "$(preflight "${AID[@]}" GITHUB_REF=refs/tags/v999.0.0 GITHUB_REF_NAME=v999.0.0)"
check "preflight: a missing updater key is an error" "error: ::error::missing secret TAURI_SIGNING_PRIVATE_KEY" \
  "$(preflight TAURI_SIGNING_PRIVATE_KEY= "${AID[@]}")"
check "preflight: a malformed identity is an error" "error: ::error::APPLE_SIGNING_IDENTITY must look like \"Developer ID Application: NAME (TEAMID)\"" "$(preflight "${AID[@]}" APPLE_SIGNING_IDENTITY=me)"

# check-entitlements.sh on ad-hoc-signed copies of a stub binary.
stub() { # NAME [ENTITLEMENTS_PLIST]: an ad-hoc-signed stub, or a counted failure
  cp /usr/bin/true "$tmp/$1"
  if ! codesign -f -s - ${2:+--entitlements "$2"} "$tmp/$1" 2>"$tmp/stub.err"; then
    echo "FAIL could not sign stub $1: $(cat "$tmp/stub.err")"; failures=$((failures + 1))
  fi
}
plist() { # ENTRY…: an entitlements plist from <key>…</key><value/> entries
  printf '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>%s</dict></plist>\n' "$*"
}
audio='<key>com.apple.security.device.audio-input</key><true/>'
plist "$audio" > "$tmp/one.plist"
plist "$audio" '<key>com.apple.security.cs.allow-jit</key><true/>' > "$tmp/two.plist"
plist '<key>com.apple.security.device.audio-input</key><string>true</string>' > "$tmp/string.plist"
stub only-audio "$tmp/one.plist"; stub extra "$tmp/two.plist"; stub string "$tmp/string.plist"; stub none
ents() { scripts/check-entitlements.sh "$tmp/$1" >/dev/null 2>&1 && echo pass || echo fail; }
check "entitlements: audio-input alone passes" pass "$(ents only-audio)"
check "entitlements: an extra entitlement fails" fail "$(ents extra)"
check "entitlements: none fails" fail "$(ents none)"
check "entitlements: audio-input as the string \"true\" fails" fail "$(ents string)"
check "entitlements: the app's own entitlements.plist passes" pass \
  "$(stub own src-tauri/entitlements.plist; ents own)"

# release-local.sh's flags are parsed before anything touches the keychain or builds.
rl() { env -u APPLE_SIGNING_IDENTITY scripts/release-local.sh "$@" >/dev/null 2>"$tmp/rl.err"; echo $?; }
check "release-local: an unknown flag is a usage error" 2 "$(rl --bogus)"
check "release-local: --test-config without a value is a usage error" 2 "$(rl --test-config)"
check "release-local: --update-url without a value is a usage error" 2 "$(rl --install --update-url)"
check "release-local: a test flag announces a test build" "1 yes" "$(rl --update-url http://127.0.0.1:1) $(grep -q 'TEST BUILD' "$tmp/rl.err" && echo yes)"
check "release-local: a plain run is not a test build" "1 no" "$(rl --install) $(grep -q 'TEST BUILD' "$tmp/rl.err" && echo yes || echo no)"

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
