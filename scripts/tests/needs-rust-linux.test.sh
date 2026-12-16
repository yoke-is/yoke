#!/bin/bash
# Test scripts/ci/needs-rust-linux.sh: which changed paths run Linux clippy on a PR.
set -uo pipefail
cd "$(dirname "$0")/../.."

fail=0
expect() { # want, then the changed paths
  local want=$1 got
  shift
  got=$(printf '%s\n' "$@" | scripts/ci/needs-rust-linux.sh)
  if [ "$got" = "$want" ]; then
    echo "ok   $want: $*"
  else
    echo "FAIL want $want, got $got: $*"
    fail=1
  fi
}

expect false src/main.ts
expect false src/agents.ts src/styles.css dev/mock.html docs/ci.md README.md REVIEW.md
expect false scripts/release-local.sh scripts/changelog/build-changelog.mjs
expect false ""
expect false my-src-tauri/notes.md
expect true src-tauri/src/lib.rs
expect true src/main.ts src-tauri/Cargo.lock
expect true src-tauri/Cargo.toml
expect true Cargo.toml
expect true .github/workflows/ci.yml
expect true .github/actions/tauri-linux-deps/action.yml
expect true scripts/ci/needs-rust-linux.sh
expect true .cargo/config.toml
expect true rust-toolchain.toml
expect true AGENTS.md
expect true src/shortcuts.json
expect true test-fixtures/secret-redaction.json
expect true LICENSES/Apache-2.0.txt
expect false package.json
exit $fail
