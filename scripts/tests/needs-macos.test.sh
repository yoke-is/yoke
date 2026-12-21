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

expect none src/main.ts
expect none src/agents.ts src/styles.css dev/mock.html docs/ci.md README.md
expect none scripts/changelog/build-changelog.mjs
expect none scripts/changelog/build-changelog.test.mjs src/main.ts
expect none src/voice/voiceLog.ts
expect none ""
expect none my-src-tauri/notes.md
expect full src-tauri/src/lib.rs
expect full src/main.ts src-tauri/Cargo.lock
expect full src-tauri/Cargo.toml
expect scripts scripts/changelog/build-changelog.mjs scripts/notary.sh
expect scripts scripts/changelog/old.mjs scripts/release-local.sh
expect full crates/x/Cargo.toml
expect full rust-toolchain
expect scripts .github/actions/setup/action.yml
expect full Cargo.toml
expect full rust-toolchain.toml
expect full .cargo/config.toml
expect full .github/workflows/ci.yml
expect scripts scripts/notary.sh
expect scripts scripts/tests/notary.test.sh
expect full src/voice/voiceLog.json
# The Rust tests embed no AGENTS.md: the Linux web job checks it (scripts/agents-md.test.ts).
expect none AGENTS.md
expect none AGENTS.md src/main.ts docs/ci.md
expect full AGENTS.md src-tauri/src/lib.rs
expect full AGENTS.md test-fixtures/agents-md-command.sh
expect full test-fixtures/secret-redaction.json
expect scripts package-lock.json
expect scripts package.json
expect scripts .github/workflows/cache-warm.yml scripts/notary.sh AGENTS.md src/main.ts
expect full scripts/build-tmux.sh
# The order of the paths doesn't matter.
expect full scripts/notary.sh src-tauri/src/lib.rs
expect full src-tauri/src/lib.rs scripts/notary.sh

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
  if [ "$(printf '%s\n' "$target" | scripts/ci/needs-macos.sh)" = full ]; then
    echo "ok   full: $target (embedded by $file)"
  else
    echo "FAIL $target is embedded by $file but does not run the macOS Rust legs"
    fail=1
  fi
done < <(grep -rEo --exclude-dir=target 'include_(str|bytes)!\("[^"]+"\)' src-tauri --include='*.rs' |
  sed -E 's/include_(str|bytes)!\("([^"]+)"\)/\2/')
# The scan reads only a literal path on the same line; any other include form must fail, not pass unread.
unread=$(grep -rnE --exclude-dir=target 'include_(str|bytes)!\(' src-tauri --include='*.rs' |
  sed -E 's/include_(str|bytes)!\("[^"]+"\)//g' | grep -E 'include_(str|bytes)!\(')
[ -z "$unread" ] || { echo "FAIL can't read these includes (use a literal path on one line):"; echo "$unread"; fail=1; }
# A Rust test can also read a file at run time, by a path from src-tauri/ ("../x"), which no include shows.
# One it reads under scripts/ or .github/, or a package file, must run the Rust legs too.
while IFS= read -r target; do
  if [ "$(printf '%s\n' "$target" | scripts/ci/needs-macos.sh)" = full ]; then
    echo "ok   full: $target (read by a Rust test)"
  else
    echo "FAIL $target is read by the Rust code but does not run the macOS Rust legs"
    fail=1
  fi
done < <(grep -rhoE --exclude-dir=target '"(\.\./)+(scripts/|\.github/|package)[^"]*"' src-tauri --include='*.rs' |
  tr -d '"' | sed -E 's|^(\.\./)+||' | sort -u)
# The Tauri configs bundle files from outside src-tauri/ (a quoted "../path" key), and tauri_build
# fails if one is missing. ../dist is the UI build output, which the web job checks.
bundled=0
while IFS= read -r target; do
  bundled=1
  if [ "$(printf '%s\n' "$target" | scripts/ci/needs-macos.sh)" = full ]; then
    echo "ok   full: $target (bundled by a src-tauri/tauri*.json)"
  else
    echo "FAIL $target is bundled by a src-tauri/tauri*.json but does not run the macOS Rust legs"
    fail=1
  fi
done < <(grep -hoE '"\.\./[^"]+"' src-tauri/tauri*.json | tr -d '"' | sed 's|^\.\./||' | grep -vE '^dist(/|$)' | sort -u)
[ "$bundled" = 1 ] || { echo "FAIL found no file outside src-tauri/ bundled by src-tauri/tauri*.json"; fail=1; }
[ "$found" = 1 ] || { echo "FAIL found no file outside src-tauri/ embedded by the Rust code"; fail=1; }

exit $fail
