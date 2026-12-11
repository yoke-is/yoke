#!/usr/bin/env bash
# Check a signed app or binary has exactly one entitlement, audio-input (without it macOS
# denies the mic). Anything more would loosen the hardened runtime without anyone deciding to.
#   scripts/check-entitlements.sh PATH
set -euo pipefail

xml="$(codesign -d --entitlements - --xml "$1" 2>/dev/null || true)"
keys="$( [ -n "$xml" ] && plutil -convert json -o - - <<<"$xml" 2>/dev/null \
  | node -e 'const e = JSON.parse(require("fs").readFileSync(0, "utf8")); for (const [k, v] of Object.entries(e)) console.log(`${k}=${JSON.stringify(v)}`)' || true)"
if [ "$keys" != "com.apple.security.device.audio-input=true" ]; then
  echo "entitlements should be exactly audio-input, are: ${keys:-none}" | tr '\n' ' ' >&2
  echo >&2
  exit 1
fi
