#!/usr/bin/env bash
# Test scripts/ci/import-certificate.sh with a throwaway self-signed code-signing
# certificate: codesign can use it without a prompt, its private key cannot be exported,
# and --remove takes the keychain off the search list again.
# It changes the user's keychain search list while it runs, so it only runs with CI=true.
set -uo pipefail
cd "$(dirname "$0")/../.."

if [ "${CI:-}" != true ]; then
  echo "skipped (changes the keychain search list; runs in CI)"
  exit 0
fi

tmp="$(mktemp -d)"
export RUNNER_TEMP="$tmp"
name="Yoke Import Test $$"
before="$(security list-keychains -d user)"
cleanup() {
  scripts/ci/import-certificate.sh --remove >/dev/null 2>&1
  rm -rf "$tmp"
}
trap cleanup EXIT

failures=0
# macOS has no `timeout`; perl's alarm kills a command that waits on a dialog.
limit() { local secs="$1"; shift; perl -e 'alarm shift; exec @ARGV' "$secs" "$@"; }
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failures=$((failures + 1)); fi
}

# LibreSSL's .p12 encryption is one `security import` reads on every macOS version.
ssl=/usr/bin/openssl
$ssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$name" \
  -addext "keyUsage=critical,digitalSignature" -addext "extendedKeyUsage=critical,codeSigning" \
  -keyout "$tmp/key.pem" -out "$tmp/cert.pem" 2>/dev/null
$ssl pkcs12 -export -inkey "$tmp/key.pem" -in "$tmp/cert.pem" -passout pass:testpw -out "$tmp/test.p12" 2>/dev/null

APPLE_CERTIFICATE="$(base64 < "$tmp/test.p12")" APPLE_CERTIFICATE_PASSWORD=testpw \
  scripts/ci/import-certificate.sh >/dev/null
check "import succeeds" 0 "$?"
keychain="$tmp/yoke-signing.keychain-db"
list="$(security list-keychains -d user)"
check "keychain is on the search list" yes "$(grep -qF "$keychain" <<<"$list" && echo yes)"
check "the p12 copy is gone" no "$([ -e "$tmp/yoke-signing.p12" ] && echo yes || echo no)"

cp /usr/bin/true "$tmp/probe"
check "codesign uses the identity without a prompt" 0 \
  "$(limit 60 codesign -s "$name" -f "$tmp/probe" >/dev/null 2>&1; echo $?)"
check "the signature names the identity" yes \
  "$(info="$(codesign -dvv "$tmp/probe" 2>&1)"; grep -qF "Authority=$name" <<<"$info" && echo yes)"
check "the private key cannot be exported" fails \
  "$(limit 30 security export -k "$keychain" -t privKeys -f pkcs12 -P x -o "$tmp/out.p12" >/dev/null 2>&1 && echo exported || echo fails)"

scripts/ci/import-certificate.sh --remove
check "--remove deletes the keychain" no "$([ -e "$keychain" ] && echo yes || echo no)"
check "--remove restores the search list" "$before" "$(security list-keychains -d user)"

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
