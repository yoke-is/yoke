#!/usr/bin/env bash
# Release workflow preflight: the tag matches the app version, the signing secrets are
# present, the App Store Connect key (if that route is used) is written to disk, and one
# complete notarization route exists. Writes TEAM, NOTARY_ROUTE and, for the key route,
# APPLE_API_KEY_PATH to $GITHUB_ENV for the later steps.
#
# Reads: GITHUB_REF, GITHUB_REF_NAME, GITHUB_ENV, RUNNER_TEMP, the APPLE_* secrets and
# APPLE_API_KEY_P8 (the .p8 file's contents).
set -euo pipefail
cd "$(dirname "$0")/../.."

err() { echo "::error::$*"; exit 1; }

if [[ "${GITHUB_REF:-}" == refs/tags/v* ]]; then
  version="$(node -p 'require("./src-tauri/tauri.conf.json").version')"
  [ "${GITHUB_REF_NAME#v}" = "$version" ] || err "tag $GITHUB_REF_NAME does not match version $version in tauri.conf.json"
fi

missing=0
for s in APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD; do
  [ -n "${!s:-}" ] || { echo "::error::missing secret $s"; missing=1; }
done
[ "$missing" = 0 ] || exit 1
[[ "$APPLE_SIGNING_IDENTITY" =~ ^Developer\ ID\ Application:\ .+\ \(([A-Z0-9]{10})\)$ ]] \
  || err "APPLE_SIGNING_IDENTITY must look like \"Developer ID Application: NAME (TEAMID)\""
echo "TEAM=${BASH_REMATCH[1]}" >> "$GITHUB_ENV"

# The key route needs the .p8 on disk; it lives under RUNNER_TEMP and the workflow removes it.
if [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_KEY_P8:-}" ]; then
  key="$RUNNER_TEMP/private_keys/AuthKey_$APPLE_API_KEY.p8"
  mkdir -p "$(dirname "$key")"
  (umask 077; printf '%s\n' "$APPLE_API_KEY_P8" > "$key")
  echo "APPLE_API_KEY_PATH=$key" >> "$GITHUB_ENV"
  # GITHUB_ENV reaches only later steps; the route check below needs it now.
  export APPLE_API_KEY_PATH="$key"
fi

route="$(scripts/notary.sh route)" || err "no complete notarization route (see scripts/notary.sh)"
echo "notarization route: $route"
echo "NOTARY_ROUTE=$route" >> "$GITHUB_ENV"
