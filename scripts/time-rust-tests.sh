#!/bin/bash
# Time each Rust test that matches FILTER on its own, slowest first, so a test that waits real time
# shows up even when the module's other tests share the wait.
# Usage (from src-tauri): ../scripts/time-rust-tests.sh FILTER [CARGO TEST ARGS...]
#   e.g. ../scripts/time-rust-tests.sh node_local:: --features dev-tools
# Prints "SECONDS  ok|FAILED  NAME" per test. Exits 1 when any test failed.
# YOKE_TIME_CARGO overrides the cargo command (default: scripts/cargo-slot.sh beside this script).
set -euo pipefail

if [ "$#" -lt 1 ] || [ -z "$1" ]; then
  printf 'usage: %s FILTER [CARGO TEST ARGS...]\n' "$0" >&2
  exit 2
fi
filter=$1
shift
cargo=${YOKE_TIME_CARGO:-"$(cd "$(dirname "$0")" && pwd)/cargo-slot.sh"}
now() { perl -MTime::HiRes=time -e 'printf "%.3f\n", time'; }

# One list read; a name listed by two test binaries is timed once (--exact runs it in both).
names=$("$cargo" test "$@" -- "$filter" --list --format terse 2>/dev/null | sed -n 's/: test$//p' | sort -u)
if [ -z "$names" ]; then
  printf 'No tests match %s\n' "$filter" >&2
  exit 3
fi

results=$(mktemp "${TMPDIR:-/tmp}/time-rust-tests.XXXXXX")
trap 'rm -f "$results"' EXIT
failed=0
while IFS= read -r name; do
  start=$(now)
  if "$cargo" test "$@" -- --exact "$name" --test-threads=1 -q </dev/null >/dev/null 2>&1; then status=ok; else status=FAILED; failed=1; fi
  end=$(now)
  printf '%s\t%s\t%s\n' "$(perl -e 'printf "%.2f", $ARGV[1] - $ARGV[0]' "$start" "$end")" "$status" "$name" >> "$results"
done <<< "$names"

sort -t "$(printf '\t')" -k1,1 -rn "$results" | awk -F '\t' '{ printf "%8ss  %-6s  %s\n", $1, $2, $3 }'
exit "$failed"
