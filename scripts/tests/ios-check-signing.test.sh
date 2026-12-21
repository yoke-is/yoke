#!/usr/bin/env bash
# Tests for scripts/ios-check-signing.sh's Info.plist checks, against a fake app folder (macOS:
# needs PlistBuddy). The entitlement check after them needs a generated Xcode project: a fake
# xcodebuild that fails stands in, so a production app that passes these checks ends there.
# Run: bash scripts/tests/ios-check-signing.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
pb=/usr/libexec/PlistBuddy
mkdir -p "$tmp/bin"
printf '#!/usr/bin/env bash\nexit 1\n' > "$tmp/bin/xcodebuild"
chmod +x "$tmp/bin/xcodebuild"

failures=0
check() { # name expected-substring actual
  case "$3" in *"$2"*) echo "ok   $1" ;; *) echo "FAIL $1: expected [$2] in [$3]"; failures=$((failures + 1)) ;; esac
}
refute() { # name unexpected-substring actual
  case "$3" in *"$2"*) echo "FAIL $1: [$2] in [$3]"; failures=$((failures + 1)) ;; *) echo "ok   $1" ;; esac
}
# app NAME [PlistBuddy commands…]: a fake .app whose Info.plist holds what the commands add.
app() {
  local dir="$tmp/$1.app"
  shift
  mkdir -p "$dir"
  "$pb" -c "Add :YokeAPNsEnvironment string production" -c "Add :CFBundleVersion string 12" "$@" "$dir/Info.plist" >/dev/null
  echo "$dir"
}
run() { PATH="$tmp/bin:$PATH" bash scripts/ios-check-signing.sh "$@" 2>&1; }

check "a production app without the export-compliance key fails" \
  "Info.plist has no ITSAppUsesNonExemptEncryption, expected false" "$(run "$(app none)" production 12)"
check "a production app that says it uses non-exempt encryption fails" \
  "ITSAppUsesNonExemptEncryption is 'true', expected 'false'" \
  "$(run "$(app yes -c 'Add :ITSAppUsesNonExemptEncryption bool true')" production 12)"
out=$(run "$(app no -c 'Add :ITSAppUsesNonExemptEncryption bool false')" production 12)
refute "a production app that says it doesn't passes the key check" "ITSAppUsesNonExemptEncryption" "$out"
check "and goes on to the entitlement check" "xcodebuild couldn't read the Release settings" "$out"
check "a sandbox app needs no export-compliance key" \
  "is sandbox, build 12" "$(run "$(app sim -c 'Set :YokeAPNsEnvironment sandbox')" sandbox 12)"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
