#!/bin/bash
# Time each Rust test that matches FILTER on its own, slowest first, so a test that waits real time
# shows up even when the module's other tests share the wait.
# Usage (from src-tauri): ../scripts/time-rust-tests.sh FILTER [CARGO TEST ARGS...]
#   e.g. ../scripts/time-rust-tests.sh node_local:: --features dev-tools
# Prints "SECONDS  ok|FAILED|not-run  NAME" per test, then the output of each failed run. A time
# covers the whole cargo call (cargo's freshness check, starting each test binary, any wait for a
# cargo slot), so compare tests with each other rather than reading one as the test's own time.
# not-run: the run executed no test by that name (an #[ignore] test, for one); it doesn't fail the run.
# Exits 1 when a test failed, 3 when none match, 4 when cargo itself failed (the build, a slot refusal).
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

work=$(mktemp -d "${TMPDIR:-/tmp}/time-rust-tests.XXXXXX")
trap 'rm -rf "$work"' EXIT

# One list read, which also builds; a name listed by two test binaries is timed once (--exact runs it in both).
if ! "$cargo" test "$@" -- "$filter" --list --format terse >"$work/list" 2>"$work/list.err"; then
  printf 'Listing the tests failed:\n' >&2
  tail -n 40 "$work/list.err" >&2
  exit 4
fi
names=$(sed -n 's/: test$//p' "$work/list" | sort -u)
if [ -z "$names" ]; then
  printf 'No tests match %s\n' "$filter" >&2
  exit 3
fi

failed=0
n=0
while IFS= read -r name; do
  n=$((n + 1))
  out="$work/run.$n"
  start=$(now)
  if "$cargo" test "$@" -- --exact "$name" --test-threads=1 </dev/null >"$out" 2>&1; then code=0; else code=$?; fi
  end=$(now)
  if [ "$code" -eq 0 ]; then
    if grep -Eq '^test result: ok\. [1-9][0-9]* passed' "$out"; then status=ok; else status=not-run; fi
  elif grep -Eq '^running [1-9][0-9]* tests?$' "$out"; then
    # The test started: a failed assert, or a crash (abort, a signal) that leaves no summary.
    status=FAILED
    failed=1
    cp "$out" "$work/failed.$n"
  else
    printf 'cargo exited %s on %s without running it:\n' "$code" "$name" >&2
    tail -n 40 "$out" >&2
    exit 4
  fi
  printf '%s\t%s\t%s\t%s\n' "$(perl -e 'printf "%.2f", $ARGV[1] - $ARGV[0]' "$start" "$end")" "$status" "$name" "$n" >> "$work/results"
done <<< "$names"

sort -t "$(printf '\t')" -k1,1 -rn "$work/results" | awk -F '\t' '{ printf "%8ss  %-7s  %s\n", $1, $2, $3 }'
for f in "$work"/failed.*; do
  [ -e "$f" ] || continue
  printf '\n--- %s ---\n' "$(awk -F '\t' -v n="${f##*.}" '$4 == n { print $3 }' "$work/results")"
  tail -n 30 "$f"
done
exit "$failed"
