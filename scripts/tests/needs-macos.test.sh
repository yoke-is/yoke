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
expect false src/agents.ts src/styles.css dev/mock.html docs/ci.md AGENTS.md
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
expect true package-lock.json
expect true package.json

exit $fail
