#!/usr/bin/env bash
# Test scripts/updater-artifacts.sh on a stub app with a throwaway signing key.
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failures=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failures=$((failures + 1)); fi
}

mkdir -p "$tmp/build/Yoke.app/Contents/MacOS"
cat > "$tmp/build/Yoke.app/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>1.2.3</string></dict></plist>
EOF
echo stub > "$tmp/build/Yoke.app/Contents/MacOS/yoke"
CI=true npx tauri signer generate -w "$tmp/key" -p testpw --ci >/dev/null 2>&1 || { echo "FAIL could not generate a test key"; exit 1; }
export TAURI_SIGNING_PRIVATE_KEY_PATH="$tmp/key" TAURI_SIGNING_PRIVATE_KEY_PASSWORD=testpw

run() { scripts/updater-artifacts.sh "$@" >/dev/null 2>"$tmp/err"; echo $?; }
manifest() { node -e 'const m = require(process.argv[1]); console.log(eval(process.argv[2]))' "$tmp/out/latest.json" "$1"; }
name=Yoke_1.2.3_aarch64.app.tar.gz

check "makes the artifacts" 0 "$(run "$tmp/build/Yoke.app" "$tmp/out")"
check "the archive holds Yoke.app and nothing beside it" Yoke.app "$(tar -tzf "$tmp/out/$name" | cut -d/ -f1 | sort -u | tr '\n' ' ' | xargs)"
check "the archive holds the binary" yes "$(tar -tzf "$tmp/out/$name" | grep -qx 'Yoke.app/Contents/MacOS/yoke' && echo yes)"
check "the signature names the version" yes "$(base64 -d < "$tmp/out/$name.sig" | grep -q 'version:1.2.3' && echo yes)"
check "latest.json has the version" 1.2.3 "$(manifest m.version)"
check "latest.json points at this version's release by default" \
  "https://github.com/yoke-is/yoke/releases/download/v1.2.3/$name" "$(manifest 'm.platforms["darwin-aarch64"].url')"
check "latest.json carries the signature" "$(tr -d '\n' < "$tmp/out/$name.sig")" "$(manifest 'm.platforms["darwin-aarch64"].signature')"
check "latest.json has an RFC 3339 date" yes "$(manifest 'm.pub_date' | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$' && echo yes)"

run "$tmp/build/Yoke.app/" "$tmp/out" http://127.0.0.1:8765/ >/dev/null
check "a URL base replaces the release URL" "http://127.0.0.1:8765/$name" "$(manifest 'm.platforms["darwin-aarch64"].url')"

check "latest.json has no notes by default" undefined "$(manifest m.notes)"
printf '## What%ss new\n\n- **Faster.** "Quoted".\n' "'" > "$tmp/notes.md"
NOTES_FILE="$tmp/notes.md" run "$tmp/build/Yoke.app" "$tmp/out" >/dev/null
check "NOTES_FILE becomes latest.json's notes" "$(cat "$tmp/notes.md")" "$(manifest m.notes)"

check "a wrong key password fails, saying so" "1 yes no" \
  "$(TAURI_SIGNING_PRIVATE_KEY_PASSWORD=nope run "$tmp/build/Yoke.app" "$tmp/out2") $(grep -qi 'wrong password' "$tmp/err" && echo yes) $([ -e "$tmp/out2/latest.json" ] && echo yes || echo no)"
check "not an app is an error" 1 "$(run "$tmp" "$tmp/out")"
check "no arguments is a usage error" 2 "$(run)"

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
