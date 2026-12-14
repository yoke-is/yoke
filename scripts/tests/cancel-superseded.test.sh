#!/usr/bin/env bash
# Tests for scripts/ci/cancel-superseded.sh, which cancels CI runs for merge-queue groups the
# queue has thrown away. `gh` is a stub that serves fixture refs and runs and logs cancels.
# Run: bash scripts/tests/cancel-superseded.test.sh
set -uo pipefail
script="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ci/cancel-superseded.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

failures=0
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failures=$((failures + 1)); fi
}

mkdir -p "$tmp/bin"
cat > "$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *matching-refs*) [ -e "$FIX/refs-fail" ] && exit 1; cat "$FIX/refs" ;;
  *"status=queued"*) cat "$FIX/runs" ;;
  *"actions/runs?"*) : ;;
  "run cancel "*) echo "$3" >> "$FIX/cancelled" ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
STUB
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" GITHUB_REPOSITORY=o/r FIX="$tmp"

run() { : > "$tmp/cancelled"; bash "$script" > "$tmp/out" 2>&1; echo $? > "$tmp/status"; }
q=gh-readonly-queue/main

# Refs the queue still holds, as "branch sha"; runs in flight, as "id branch sha".
printf '%s\n' "$q/pr-1-a aaa" "$q/pr-2-b bbb" > "$tmp/refs"
printf '%s\n' "11 $q/pr-1-a aaa" "12 $q/pr-2-b old" "13 $q/pr-3-c ccc" "14 $q/pr-2-b bbb" > "$tmp/runs"
GITHUB_SHA=zzz run
expect "exits 0" 0 "$(cat "$tmp/status")"
expect "cancels runs whose group is gone or was rebuilt, keeps live ones" "12 13" "$(xargs < "$tmp/cancelled")"

GITHUB_SHA=ccc run
expect "never cancels the run for the group that started this sweep" "12" "$(xargs < "$tmp/cancelled")"

touch "$tmp/refs-fail"; GITHUB_SHA=zzz run; rm "$tmp/refs-fail"
expect "a failed ref lookup cancels nothing" "" "$(xargs < "$tmp/cancelled")"
expect "and fails the job" 1 "$(cat "$tmp/status")"

: > "$tmp/runs"; GITHUB_SHA=zzz run
expect "nothing in flight: nothing to cancel" "" "$(xargs < "$tmp/cancelled")"

exit $((failures > 0))
