#!/bin/bash
# Read changed paths (one per line) on stdin and print "true" if any of them can change the
# result of CI's macOS legs (Rust build, tests and clippy, the release-script tests, the bundled
# tmux), else "false". A UI-only change is checked by the Linux web job alone.
# Usage: git diff --name-only --no-renames BASE HEAD | scripts/ci/needs-macos.sh
set -euo pipefail

macos='^(src-tauri/|scripts/|\.github/|\.cargo/)'
# Cargo manifests anywhere, and the toolchain pin.
macos+='|(^|/)Cargo\.(toml|lock)$|(^|/)rust-toolchain(\.toml)?$'
# Read by the Rust build and tests through include_str! (needs-macos.test.sh finds every such file).
macos+='|^src/assets/yoke-lockup-line\.svg$|^src/voice/voiceLog\.json$|^src/limitPauseCases\.json$|^src/shortcuts\.json$|^AGENTS\.md$|^test-fixtures/|^relay/test/fixtures/import-contract\.json$'
# Bundled into the app by src-tauri/tauri*.json; the build fails if one is missing.
macos+='|^NOTICE-(sparkle|kitchen)$|^LICENSES/'
# The Tauri CLI comes from here; the release-script tests run it, and it must match the Rust crate.
macos+='|^package(-lock)?\.json$'
# The changelog scripts' tests (*.test.mjs) run in the web job's npm test, through vitest's default include.
ui_only='^scripts/changelog/'

while IFS= read -r path; do
  [ -n "$path" ] || continue
  [[ $path =~ $ui_only ]] && continue
  if [[ $path =~ $macos ]]; then
    echo true
    exit 0
  fi
done
echo false
