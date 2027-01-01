#!/usr/bin/env bash
# Check a Developer ID-signed Yoke.app (and its DMG) before it is handed to anyone.
#
# Usage: scripts/verify-bundle.sh --team TEAMID APP [DMG] [--notarized]
#   Always: the app's signature is valid and strict, signed by a Developer ID Application
#   certificate of TEAMID, with the hardened runtime and audio-input and camera as its only entitlements, and
#   Contents/MacOS holds `tmux`, `yoke`, `yoke-session` and the node `yoked`, with each helper
#   signed by TEAMID with the hardened runtime.
#   A DMG, if given, is signed by the same team.
#   --notarized: also the stapled tickets and Gatekeeper's verdict on the app and the DMG, and
#   the ticket stapled to the copy of the app inside the DMG.
set -euo pipefail

usage() { echo "usage: scripts/verify-bundle.sh --team TEAMID APP [DMG] [--notarized]" >&2; exit 2; }
team="" app="" dmg="" notarized=0
while [ $# -gt 0 ]; do
  case "$1" in
    --team) [ $# -ge 2 ] || usage; team="$2"; shift 2 ;;
    --notarized) notarized=1; shift ;;
    -*) usage ;;
    *) if [ -z "$app" ]; then app="$1"; elif [ -z "$dmg" ]; then dmg="$1"; else usage; fi; shift ;;
  esac
done
[ -n "$team" ] && [ -d "$app" ] || usage

fail() { echo "verify: FAIL: $*" >&2; exit 1; }
ok() { echo "verify: ok: $*"; }

codesign --verify --strict --verbose=2 "$app" || fail "codesign --verify --strict on $app"
info="$(codesign -dv --verbose=4 "$app" 2>&1)"
grep -q "^Authority=Developer ID Application: .*($team)\$" <<<"$info" || fail "app not signed by a Developer ID Application certificate of team $team"
grep -q "^TeamIdentifier=$team\$" <<<"$info" || fail "app TeamIdentifier is not $team"
grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]*\(.*runtime' <<<"$info" || fail "app is not signed with the hardened runtime"
ok "app signed by team $team with the hardened runtime"
# What the node asks of the app before it starts an agent for it (yoked/caller.rs).
codesign --verify -R="identifier \"is.yoke.app\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$team\"" "$app" || fail "the node wouldn't take agents from this app: it doesn't meet the requirement in yoked/caller.rs"
ok "the node takes agents from this app"

"$(dirname "$0")/check-entitlements.sh" "$app" || fail "entitlements of $app"
ok "the only entitlements are audio-input and camera"

bins="$(LC_ALL=C ls -A "$app/Contents/MacOS" | tr '\n' ' ')"
[ "$bins" = "tmux yoke yoke-session yoked " ] || fail "Contents/MacOS should hold only tmux, yoke, yoke-session and yoked, has: $bins"
for binary in tmux yoke-session yoked; do
  binary_info="$(codesign -dv --verbose=4 "$app/Contents/MacOS/$binary" 2>&1)"
  grep -q "^TeamIdentifier=$team\$" <<<"$binary_info" || fail "$binary TeamIdentifier is not $team"
  grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]*\(.*runtime' <<<"$binary_info" || fail "$binary is not signed with the hardened runtime"
  ok "$binary signed by team $team with the hardened runtime"
done
# What a development build of the node says instead of asking for Touch ID (yoked/confirm.rs).
rc=0
grep -qaF 'This development build of Yoke never asks for Touch ID or a password.' "$app/Contents/MacOS/yoked" || rc=$?
[ "$rc" = 1 ] || fail "yoked is a development build, which never asks for Touch ID, or can't be read"
ok "yoked is a release build, which asks for Touch ID"

if [ -n "$dmg" ]; then
  codesign --verify --verbose=2 "$dmg" || fail "codesign --verify on $dmg"
  # Captured first: under pipefail, `codesign | grep -q` fails when grep stops reading early.
  dmg_info="$(codesign -dv --verbose=4 "$dmg" 2>&1)"
  grep -q "^TeamIdentifier=$team\$" <<<"$dmg_info" || fail "DMG TeamIdentifier is not $team"
  ok "DMG signed by team $team"
fi

if [ "$notarized" = 1 ]; then
  xcrun stapler validate "$app" || fail "no notarization ticket stapled to $app"
  verdict="$(spctl --assess --type execute --verbose=4 "$app" 2>&1 || true)"
  grep -q 'accepted' <<<"$verdict" && grep -q 'source=Notarized Developer ID' <<<"$verdict" || fail "Gatekeeper did not accept the app: $verdict"
  ok "app notarized, stapled and accepted by Gatekeeper"
  if [ -n "$dmg" ]; then
    xcrun stapler validate "$dmg" || fail "no notarization ticket stapled to $dmg"
    verdict="$(spctl --assess --type open --context context:primary-signature --verbose=4 "$dmg" 2>&1 || true)"
    grep -q 'accepted' <<<"$verdict" && grep -q 'source=Notarized Developer ID' <<<"$verdict" || fail "Gatekeeper did not accept the DMG: $verdict"
    ok "DMG notarized, stapled and accepted by Gatekeeper"
    # What people install is the app inside the DMG; without its own ticket, its first launch
    # needs a network connection for Gatekeeper to look the notarization up.
    mnt="$(mktemp -d)"
    hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$mnt" "$dmg" >/dev/null || fail "could not mount $dmg"
    inside=0
    xcrun stapler validate "$mnt/$(basename "$app")" >/dev/null 2>&1 && inside=1
    hdiutil detach -quiet "$mnt" || true
    rmdir "$mnt" 2>/dev/null || true
    [ "$inside" = 1 ] || fail "the app inside $dmg has no stapled notarization ticket"
    ok "the app inside the DMG carries its notarization ticket"
  fi
fi
