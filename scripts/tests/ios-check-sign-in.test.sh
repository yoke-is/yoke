#!/usr/bin/env bash
# Tests for scripts/ios-check-sign-in.sh against fake app folders (macOS: needs PlistBuddy).
# Run: bash scripts/tests/ios-check-sign-in.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failures=0
# check NAME EXIT SUBSTRING ISSUER CLIENT_ID [APP]: "-" leaves the variable unset.
check() {
  local name="$1" want="$2" text="$3" issuer="$4" client="$5" out code
  shift 5
  out=$(
    unset YOKE_CLERK_ISSUER YOKE_CLERK_CLIENT_ID
    [ "$issuer" = - ] || export YOKE_CLERK_ISSUER="$issuer"
    [ "$client" = - ] || export YOKE_CLERK_CLIENT_ID="$client"
    bash scripts/ios-check-sign-in.sh "$@" 2>&1
  )
  code=$?
  case "$code:$out" in
    "$want:"*"$text"*) echo "ok   $name" ;;
    *) echo "FAIL $name: expected exit $want and [$text], got exit $code and [$out]"; failures=$((failures + 1)) ;;
  esac
}
# app NAME TEXT: a fake .app whose executable holds TEXT between bytes that aren't text.
app() {
  local dir="$tmp/$1.app"
  mkdir -p "$dir"
  /usr/libexec/PlistBuddy -c 'Add :CFBundleExecutable string Phone' "$dir/Info.plist" >/dev/null
  printf '\0\377%s\0\377' "$2" > "$dir/Phone"
  echo "$dir"
}
issuer=https://clerk.example.test
client=AbCd1234EfGh5678

check "both values set" 0 "are set" "$issuer" "$client"
check "an empty client id" 1 "YOKE_CLERK_CLIENT_ID is empty" "$issuer" ""
check "no client id" 1 "YOKE_CLERK_CLIENT_ID is empty" "$issuer" -
check "an empty issuer" 1 "YOKE_CLERK_ISSUER is empty" "" "$client"
check "no issuer" 1 "YOKE_CLERK_ISSUER is empty" - "$client"
check "an issuer without https" 1 "YOKE_CLERK_ISSUER isn't an https:// address" "http://clerk.example.test" "$client"
check "an issuer with no host" 1 "YOKE_CLERK_ISSUER isn't an https:// address" "https://" "$client"
check "an issuer with a path" 1 "YOKE_CLERK_ISSUER isn't an https:// address" "$issuer/v1" "$client"
check "a client id with a space in it" 1 "YOKE_CLERK_CLIENT_ID isn't a client id" "$issuer" "AbCd 1234"
check "a client id with a line end after it" 1 "YOKE_CLERK_CLIENT_ID isn't a client id" "$issuer" "$client"$'\n '

check "an app built with both" 0 "was built with" "$issuer" "$client" "$(app both "$issuer$client")"
check "an issuer given with a slash at its end, which the app drops" 0 "was built with" "$issuer/" "$client" "$(app slash "$issuer$client")"
check "an app built with neither" 1 "wasn't built with YOKE_CLERK_ISSUER" "$issuer" "$client" "$(app neither nothing)"
check "an app built without the client id" 1 "wasn't built with YOKE_CLERK_CLIENT_ID" "$issuer" "$client" "$(app half "$issuer")"
check "an app built for another issuer" 1 "wasn't built with YOKE_CLERK_ISSUER" "$issuer" "$client" "$(app other "https://clerk.other.test$client")"
check "a dot in the issuer matches only a dot" 1 "wasn't built with YOKE_CLERK_ISSUER" "$issuer" "$client" "$(app dot "https://clerkXexample.test$client")"
check "an empty value fails before the app is read" 1 "YOKE_CLERK_CLIENT_ID is empty" "$issuer" "" "$(app empty "$issuer$client")"
check "an app that isn't there" 1 "has no executable" "$issuer" "$client" "$tmp/gone.app"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
