#!/usr/bin/env bash
# Check a signed app or binary has exactly two entitlements, audio-input and camera (without
# them the hardened runtime denies the mic and the camera, which a screen video's bubble uses).
# Anything more would loosen the hardened runtime without anyone deciding to.
#   scripts/check-entitlements.sh PATH
set -euo pipefail

xml="$(codesign -d --entitlements - --xml "$1" 2>/dev/null || true)"
keys="$( [ -n "$xml" ] && plutil -convert json -o - - <<<"$xml" 2>/dev/null \
  | node -e 'const e = JSON.parse(require("fs").readFileSync(0, "utf8")); for (const [k, v] of Object.entries(e)) console.log(`${k}=${JSON.stringify(v)}`)' | LC_ALL=C sort || true)"
want="com.apple.security.device.audio-input=true
com.apple.security.device.camera=true"
if [ "$keys" != "$(printf '%b' "$want")" ]; then
  echo "entitlements should be exactly audio-input and camera, are: ${keys:-none}" | tr '\n' ' ' >&2
  echo >&2
  exit 1
fi
