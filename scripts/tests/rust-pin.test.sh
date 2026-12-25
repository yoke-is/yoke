#!/bin/bash
# Test that every workflow gets its Rust from .github/actions/rust, which pins one exact version.
# On rustup's floating stable, a new release's clippy can fail every pull request and merge group
# the day it comes out.
set -uo pipefail
cd "$(dirname "$0")/../.."
action=.github/actions/rust/action.yml
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }

code() { sed -e 's/^[[:space:]]*#.*$//' -e 's/[[:space:]]#.*$//' "$1"; }

if [ -f "$action" ] && code "$action" | grep -Eq '^ +toolchain: "?[0-9]+\.[0-9]+\.[0-9]+"?$'; then
  ok "$action pins an exact Rust version"
else
  bad "$action must set toolchain to an exact version, such as 1.101.0"
fi

for file in .github/workflows/*.yml .github/actions/*/action.yml; do
  [ "$file" = "$action" ] && continue
  own=$(code "$file" | grep -nE 'rust-toolchain|rustup ')
  [ -z "$own" ] || bad "$file sets up Rust itself; use ./.github/actions/rust: $own"
done

# Each job that compiles Rust: the runner image has a Rust of its own, which changes with the image.
# The npm scripts are relay/'s, whose pre-scripts build the redactor.
found=0
for file in .github/workflows/*.yml; do
  while read -r job pinned; do
    found=$((found + 1))
    if [ "$pinned" = 1 ]; then ok "$file: $job uses the pinned Rust"; else bad "$file: $job runs cargo on the runner's own Rust; add ./.github/actions/rust before it"; fi
  done < <(code "$file" | awk '
    function done_job() { if (job != "" && cargo) print job, first }
    /^jobs:/ { jobs = 1; next }
    jobs && /^  [A-Za-z0-9_-]+:/ { done_job(); job = $1; sub(/:.*/, "", job); cargo = 0; pinned = 0; next }
    /uses: \.\/\.github\/actions\/rust$/ { pinned = 1 }
    /cargo (build|check|test|clippy|fmt|run|metadata)|cargo-slot\.sh|npx tauri|build:redact|npm run (test:workerd|test:selfhost|test:node|package:selfhost|check:bundle)/ { if (!cargo) first = pinned; cargo = 1 }
    END { done_job() }
  ')
done
[ "$found" -gt 0 ] || bad "found no job that compiles Rust; this test no longer reads the workflows"

exit "$fail"
