#!/bin/bash
# Test scripts/ci/needs-macos.sh: which changed paths send a PR to the macOS CI legs.
set -uo pipefail
cd "$(dirname "$0")/../.."

fail=0
expect() { # want, then the changed paths
  local want=$1 got
  shift
  got=$(printf '%s\n' "$@" | scripts/ci/needs-macos.sh)
  if [ "$got" = "$want" ]; then
    echo "ok   $want: $*"
  else
    echo "FAIL want $want, got $got: $*"
    fail=1
  fi
}

expect false src/main.ts
expect false src/agents.ts src/styles.css dev/mock.html docs/ci.md README.md
expect false scripts/changelog/build-changelog.mjs
expect false scripts/changelog/build-changelog.test.mjs src/main.ts
expect false src/voice/voiceLog.ts
expect false ""
expect false my-src-tauri/notes.md
expect true src-tauri/src/lib.rs
expect true src/main.ts src-tauri/Cargo.lock
expect true src-tauri/Cargo.toml
expect true scripts/changelog/build-changelog.mjs scripts/notary.sh
expect true scripts/changelog/old.mjs scripts/release-local.sh
expect true crates/x/Cargo.toml
expect true rust-toolchain
expect true .github/actions/setup/action.yml
expect true Cargo.toml
expect true rust-toolchain.toml
expect true .cargo/config.toml
expect true .github/workflows/ci.yml
expect true scripts/notary.sh
expect true scripts/tests/notary.test.sh
expect true src/voice/voiceLog.json
# The Rust tests embed no AGENTS.md: the Linux web job checks it (scripts/agents-md.test.ts).
expect false AGENTS.md
expect false AGENTS.md src/main.ts docs/ci.md
expect true AGENTS.md src-tauri/src/lib.rs
expect true AGENTS.md test-fixtures/agents-md-command.sh
expect true test-fixtures/secret-redaction.json
expect true package-lock.json
expect true package.json

# Every file outside src-tauri/ that the Rust code embeds or the app bundles must send a change to the macOS legs,
# or a change to it alone could break the Rust build or tests without running them.
root=$(pwd -P)
found=0
while IFS=: read -r file rel; do
  dir=$(dirname "$file")
  target="$(cd "$dir/$(dirname "$rel")" 2>/dev/null && pwd -P)/$(basename "$rel")"
  [ -e "$target" ] || { echo "FAIL $file includes $rel, which does not exist"; fail=1; continue; }
  target=${target#"$root"/}
  case "$target" in src-tauri/*) continue ;; esac
  found=1
  if [ "$(printf '%s\n' "$target" | scripts/ci/needs-macos.sh)" = true ]; then
    echo "ok   true: $target (embedded by $file)"
  else
    echo "FAIL $target is embedded by $file but does not run the macOS legs"
    fail=1
  fi
done < <(grep -rEo --exclude-dir=target 'include_(str|bytes)!\("[^"]+"\)' src-tauri --include='*.rs' |
  sed -E 's/include_(str|bytes)!\("([^"]+)"\)/\2/')
# The scan reads only a literal path on the same line; any other include form must fail, not pass unread.
unread=$(grep -rnE --exclude-dir=target 'include_(str|bytes)!\(' src-tauri --include='*.rs' |
  sed -E 's/include_(str|bytes)!\("[^"]+"\)//g' | grep -E 'include_(str|bytes)!\(')
[ -z "$unread" ] || { echo "FAIL can't read these includes (use a literal path on one line):"; echo "$unread"; fail=1; }
# The Tauri configs bundle files from outside src-tauri/ (a quoted "../path" key), and tauri_build
# fails if one is missing. ../dist is the UI build output, which the web job checks.
bundled=0
while IFS= read -r target; do
  bundled=1
  if [ "$(printf '%s\n' "$target" | scripts/ci/needs-macos.sh)" = true ]; then
    echo "ok   true: $target (bundled by a src-tauri/tauri*.json)"
  else
    echo "FAIL $target is bundled by a src-tauri/tauri*.json but does not run the macOS legs"
    fail=1
  fi
done < <(grep -hoE '"\.\./[^"]+"' src-tauri/tauri*.json | tr -d '"' | sed 's|^\.\./||' | grep -vE '^dist(/|$)' | sort -u)
[ "$bundled" = 1 ] || { echo "FAIL found no file outside src-tauri/ bundled by src-tauri/tauri*.json"; fail=1; }
[ "$found" = 1 ] || { echo "FAIL found no file outside src-tauri/ embedded by the Rust code"; fail=1; }

exit $fail
