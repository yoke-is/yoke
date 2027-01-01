#!/bin/bash
# Read changed paths (one per line) on stdin and print which of CI's macOS legs they need:
#   full     the Rust legs (build, tests and clippy, the bundled tmux) and the script tests
#   scripts  only the script tests, under Apple's bash 3.2: nothing the Rust legs read changed
#   none     neither; a UI-only change is checked by the Linux web job alone
# Usage: git diff --name-only --no-renames BASE HEAD | scripts/ci/needs-macos.sh
set -euo pipefail

full='^(src-tauri/|\.cargo/)'
# Cargo manifests anywhere, a rustup toolchain file, and the Rust version CI is pinned to.
full+='|(^|/)Cargo\.(toml|lock)$|(^|/)rust-toolchain(\.toml)?$|^\.github/actions/rust/'
# Read by the Rust build and tests through include_str! (needs-macos.test.sh finds every such file).
full+='|^src/assets/yoke-lockup-line\.svg$|^src/voice/voiceLog\.json$|^src/limitPauseCases\.json$|^src/shortcuts\.json$|^test-fixtures/|^relay/test/fixtures/import-contract\.json$'
# A Rust test holds its check for a development node to the words that node says.
full+='|^scripts/verify-bundle\.sh$'
# Bundled into the app by src-tauri/tauri*.json; the build fails if one is missing.
full+='|^NOTICE-(sparkle|kitchen|unicode)$|^LICENSES/'
# CI's own workflow defines the legs, and a Rust test reads it; the scripts build the bundled tmux and
# pick the voice leg's tests.
full+='|^\.github/workflows/ci\.yml$|^scripts/build-tmux\.sh$|^scripts/ci/voice-(tests\.sh|leg-share\.txt)$'
full+='|^scripts/private-image-tracker-probe\.py$'
# Also read through include_str!: the moments Memory asks Sparkle for.
full+='|^src/memory/momentCatalog\.json$'
# Embedded in the app through include_str!, which runs it on each Mac.
full+='|^scripts/worktree-cleanup\.py$'
# The script tests, and the Tauri CLI the release-script tests run.
scripts='^(scripts/|\.github/)|^package(-lock)?\.json$'
# The changelog scripts' tests (*.test.mjs) run in the web job's npm test, through vitest's default include.
ui_only='^scripts/changelog/'

need=none
while IFS= read -r path; do
  [ -n "$path" ] || continue
  [[ $path =~ $ui_only ]] && continue
  if [[ $path =~ $full ]]; then
    echo full
    exit 0
  fi
  if [[ $path =~ $scripts ]]; then need=scripts; fi
done
echo "$need"
