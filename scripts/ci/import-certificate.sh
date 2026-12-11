#!/usr/bin/env bash
# Import the Developer ID certificate into a temporary keychain, with its private key
# marked not exportable (`security import -x`), and put that keychain on the search list
# so `codesign -s "$APPLE_SIGNING_IDENTITY"` finds it. The build step then needs only the
# identity name: the .p12 and its password never reach the build or its dependencies'
# build scripts.
#
#   scripts/ci/import-certificate.sh           import (APPLE_CERTIFICATE is the .p12 in base64)
#   scripts/ci/import-certificate.sh --remove  delete the keychain again
#
# Reads APPLE_CERTIFICATE, APPLE_CERTIFICATE_PASSWORD and RUNNER_TEMP.
set -euo pipefail

keychain="$RUNNER_TEMP/yoke-signing.keychain-db"

if [ "${1:-}" = --remove ]; then
  [ -e "$keychain" ] && security delete-keychain "$keychain"
  exit 0
fi

# A password nobody needs again: the keychain lives for this job only.
password="$(openssl rand -hex 24)"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$password" "$keychain"

p12="$RUNNER_TEMP/yoke-signing.p12"
(umask 077; printf '%s' "$APPLE_CERTIFICATE" | base64 --decode > "$p12")
trap 'rm -f "$p12"' EXIT
security import "$p12" -k "$keychain" -P "$APPLE_CERTIFICATE_PASSWORD" -x -T /usr/bin/codesign >/dev/null
# Lets codesign use the key without a confirmation dialog.
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" >/dev/null

existing=()
while IFS= read -r k; do
  k="${k#"${k%%[![:space:]]*}"}"
  existing+=("${k//\"/}")
done < <(security list-keychains -d user)
security list-keychains -d user -s "$keychain" "${existing[@]}"
echo "imported into $keychain"
