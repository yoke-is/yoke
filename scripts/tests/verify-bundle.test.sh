#!/usr/bin/env bash
# Tests for the app's executable list and scripts/verify-bundle.sh --notarized on a DMG.
# It must refuse a DMG whose app has no stapled ticket, even when the app beside it and the DMG
# itself are stapled. codesign, spctl and `xcrun stapler` are fakes; the DMGs are real
# (hdiutil), so the check runs on the app as it sits inside the image.
# The fake stapler calls an app stapled when it holds Contents/CodeResources-ticket.
# Run: bash scripts/tests/verify-bundle.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"
cat > "$tmp/bin/codesign" <<'EOF'
#!/usr/bin/env bash
case " $* " in
  *" --entitlements "*) cat <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.device.audio-input</key><true/><key>com.apple.security.device.camera</key><true/></dict></plist>
XML
  ;;
  # The binary named by OTHER_TEAM reads as signed by another team.
  *" -dv "*) team=TEAM1; [ -n "${OTHER_TEAM:-}" ] && [ "${!#}" != "${!#%/"$OTHER_TEAM"}" ] && team=TEAM2
    printf '%s\n' "Authority=Developer ID Application: Test ($team)" "TeamIdentifier=$team" \
      "CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1+1 location=embedded" >&2 ;;
esac
exit 0
EOF
cat > "$tmp/bin/spctl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*: accepted" "source=Notarized Developer ID" >&2
EOF
cat > "$tmp/bin/xcrun" <<'EOF'
#!/usr/bin/env bash
[ "$1 $2" = "stapler validate" ] || exit 1
[ -f "$3" ] || [ -f "$3/Contents/CodeResources-ticket" ]
EOF
chmod +x "$tmp/bin/"*

failures=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failures=$((failures + 1)); fi
}

# app DIR: a Yoke.app with the binaries verify-bundle.sh expects.
app() {
  mkdir -p "$1/Yoke.app/Contents/MacOS" &&
    touch "$1/Yoke.app/Contents/MacOS/"{tmux,yoke,yoke-session,yoked}
}
staple() { touch "$1/Yoke.app/Contents/CodeResources-ticket"; }
dmg() { # SRCDIR OUT
  hdiutil create -quiet -fs HFS+ -volname Yoke -srcfolder "$1" -format UDZO "$2" || { echo "hdiutil create failed" >&2; exit 1; }
}
# verify APP DMG: "pass" or "fail", then whether it named the app inside the DMG.
verify() {
  local out rc=0
  out="$(PATH="$tmp/bin:$PATH" bash scripts/verify-bundle.sh --team TEAM1 "$1" "$2" --notarized 2>&1)" || rc=$?
  [ "$rc" = 0 ] && printf pass || printf fail
  grep -q 'the app inside .* has no stapled notarization ticket' <<<"$out" && printf ' inside' || true
}

# Built after stapling: the copy in the DMG carries the ticket.
app "$tmp/good"; staple "$tmp/good"; dmg "$tmp/good" "$tmp/good.dmg"
check "a DMG made from the stapled app passes" pass "$(verify "$tmp/good/Yoke.app" "$tmp/good.dmg")"

# Built before stapling: the app on disk is stapled afterwards, the copy in the DMG is not.
app "$tmp/early"; dmg "$tmp/early" "$tmp/early.dmg"; staple "$tmp/early"
check "a DMG made before the app was stapled fails on the app inside" "fail inside" "$(verify "$tmp/early/Yoke.app" "$tmp/early.dmg")"

rm -f "$tmp/good/Yoke.app/Contents/MacOS/yoke-session"
check "a bundle missing yoke-session fails" fail "$(verify "$tmp/good/Yoke.app" "$tmp/good.dmg")"
touch "$tmp/good/Yoke.app/Contents/MacOS/yoke-session"
rm -f "$tmp/good/Yoke.app/Contents/MacOS/yoked"
check "a bundle missing the node, yoked, fails" fail "$(verify "$tmp/good/Yoke.app" "$tmp/good.dmg")"
touch "$tmp/good/Yoke.app/Contents/MacOS/yoked"
check "a yoked signed by another team fails" fail "$(OTHER_TEAM=yoked verify "$tmp/good/Yoke.app" "$tmp/good.dmg")"
check "the same bundle with every helper signed by the team passes" pass "$(verify "$tmp/good/Yoke.app" "$tmp/good.dmg")"
echo 'This development build of Yoke never asks for Touch ID or a password.' > "$tmp/good/Yoke.app/Contents/MacOS/yoked"
check "a development build of yoked, which never asks for Touch ID, fails" fail "$(verify "$tmp/good/Yoke.app" "$tmp/good.dmg")"
: > "$tmp/good/Yoke.app/Contents/MacOS/yoked"
touch "$tmp/good/Yoke.app/Contents/MacOS/yoke-roundtrip"
check "an unexpected development binary fails" fail "$(verify "$tmp/good/Yoke.app" "$tmp/good.dmg")"

[ "$failures" = 0 ] && echo "all verify-bundle tests passed" || { echo "$failures failed"; exit 1; }
