#!/usr/bin/env bash
# Run `xcrun notarytool` with credentials chosen from the environment, so the
# local release script and the release workflow authenticate the same way.
#
# Usage: scripts/notary.sh route                 print the chosen route (never a credential)
#        scripts/notary.sh <notarytool args…>    e.g. `submit Yoke.dmg --wait`, `history`
#
# Routes, first complete one wins (empty variables count as unset):
#   profile   NOTARY_PROFILE                                a `notarytool store-credentials` keychain profile
#   api-key   APPLE_API_KEY, APPLE_API_ISSUER, APPLE_API_KEY_PATH   App Store Connect API key (.p8 file)
#   apple-id  APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID       Apple ID + app-specific password
# A route with only some of its variables set is an error, not a fallthrough, so a
# missing secret is named instead of silently switching routes.
set -euo pipefail

# The real xcrun; tests point this at a fake.
XCRUN="${NOTARY_XCRUN:-xcrun}"

have() { [ -n "${!1:-}" ]; }

# Prints the route, or names what is missing and returns 1.
pick_route() {
  if have NOTARY_PROFILE; then
    echo profile
    return
  fi
  local api=0 aid=0 v
  for v in APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH; do have "$v" && api=$((api + 1)); done
  for v in APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID; do have "$v" && aid=$((aid + 1)); done
  if [ "$api" -gt 0 ] && [ "$api" -lt 3 ]; then
    echo "notary: incomplete App Store Connect key: need APPLE_API_KEY, APPLE_API_ISSUER and APPLE_API_KEY_PATH" >&2
    return 1
  fi
  if [ "$api" -eq 3 ]; then
    if [ ! -f "$APPLE_API_KEY_PATH" ]; then
      echo "notary: APPLE_API_KEY_PATH is not a file" >&2
      return 1
    fi
    echo api-key
    return
  fi
  if [ "$aid" -eq 3 ]; then
    echo apple-id
    return
  fi
  if [ "$aid" -gt 0 ]; then
    echo "notary: incomplete Apple ID credentials: need APPLE_ID, APPLE_PASSWORD and APPLE_TEAM_ID" >&2
  else
    echo "notary: no credentials: set NOTARY_PROFILE, the APPLE_API_KEY trio or the APPLE_ID trio" >&2
  fi
  return 1
}

route="$(pick_route)"
if [ "${1:-}" = route ]; then
  echo "$route"
  exit 0
fi
[ $# -gt 0 ] || { echo "usage: scripts/notary.sh route | <notarytool args…>" >&2; exit 2; }

case "$route" in
  profile) auth=(--keychain-profile "$NOTARY_PROFILE") ;;
  api-key) auth=(--key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER") ;;
  apple-id) auth=(--apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID") ;;
esac
exec "$XCRUN" notarytool "$@" "${auth[@]}"
