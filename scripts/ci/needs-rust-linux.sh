#!/bin/bash
# Read changed paths (one per line) on stdin and print "true" if any of them can change the
# result of CI's Linux clippy (the Rust crate, its Cargo files, toolchain and cargo config, the
# files it embeds or bundles, the CI that runs it), else "false". UI- and docs-only changes skip
# it, so a slow apt mirror can't hold them up.
# Usage: git diff --name-only --no-renames BASE HEAD | scripts/ci/needs-rust-linux.sh
set -euo pipefail

rust='^(src-tauri/|\.github/|scripts/ci/|\.cargo/)|(^|/)Cargo\.(toml|lock)$|(^|/)rust-toolchain(\.toml)?$'
# Embedded by include_str! or bundled by src-tauri/tauri*.json: renaming or deleting one fails the
# build (needs-macos.test.sh finds every such file and checks both classifiers).
rust+='|^src/voice/voiceLog\.json$|^src/limitPauseCases\.json$|^src/shortcuts\.json$|^AGENTS\.md$|^test-fixtures/'
rust+='|^NOTICE-sparkle$|^LICENSES/'

while IFS= read -r path; do
  [ -n "$path" ] || continue
  if [[ $path =~ $rust ]]; then
    echo true
    exit 0
  fi
done
echo false
