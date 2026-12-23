#!/usr/bin/env bash
# Tests for scripts/ios-check-icon.sh, against a copy of it and the icon set in a scratch repo
# (macOS: needs sips).
# Run: bash scripts/tests/ios-check-icon.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failures=0
check() { # name expected-substring actual
  case "$3" in *"$2"*) echo "ok   $1" ;; *) echo "FAIL $1: expected [$2] in [$3]"; failures=$((failures + 1)) ;; esac
}
refused() { # name expected-substring: the script says it and fails
  local out
  out=$(run)
  check "$1" "$2" "$out"
  check "  and the check fails" "exit 1" "$out"
}
set="$tmp/repo/src-tauri-ios/icons/ios"
mkdir -p "$tmp/repo/scripts" "$set"
cp scripts/ios-check-icon.sh "$tmp/repo/scripts/"
cp src-tauri-ios/icons/ios/*.png "$set/"
app="$tmp/Yoke.app"
packed="$app/AppIcon60x60@2x.png"
mkdir "$app"
run() { bash "$tmp/repo/scripts/ios-check-icon.sh" "$app" 2>&1; echo "exit $?"; }

refused "an app with no icon is refused" "has no AppIcon60x60@2x.png"
# Through TIFF and back: other bytes, the same picture, as when Xcode packs it.
sips -s format tiff "$set/AppIcon-60x60@2x.png" --out "$tmp/icon.tiff" >/dev/null
sips -s format png "$tmp/icon.tiff" --out "$packed" >/dev/null
check "the test's packed copy has other bytes" differ "$(cmp "$set/AppIcon-60x60@2x.png" "$packed")"
check "Yoke's icon passes" "exit 0" "$(run)"
sips -r 180 "$packed" >/dev/null
refused "another picture of the same size is refused" "isn't Yoke's icon"
cp "$set/AppIcon-60x60@3x.png" "$packed"
refused "another size is refused" "the sizes differ"

sips -s format png "$tmp/icon.tiff" --out "$packed" >/dev/null
cp src-tauri/icons/icon.png "$set/AppIcon-512@2x.png"
refused "an icon with an alpha channel is refused, whatever the app shows" "AppIcon-512@2x.png has an alpha channel"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
