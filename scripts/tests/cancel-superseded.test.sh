#!/usr/bin/env bash
# Tests for scripts/ci/cancel-superseded.sh, which cancels CI runs for merge-queue groups the
# queue has thrown away. `gh` is a stub that serves fixture API JSON through the script's own
# --jq filters (with jq) and logs cancels.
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
jqf=""; for ((i = 1; i <= $#; i++)); do [ "${!i}" = --jq ] && { j=$((i + 1)); jqf=${!j}; }; done
serve() { [ -e "$FIX/$1-fail" ] && exit 1; jq -r "$jqf" "$FIX/$1.json"; }
case "$*" in
  *matching-refs*) serve refs; echo refs >> "$FIX/order" ;;
  *"status=queued"*) serve runs; echo runs >> "$FIX/order" ;;
  *"actions/runs?"*) [ -e "$FIX/runs-fail" ] && exit 1; echo '{"workflow_runs":[]}' | jq -r "$jqf" ;;
  "run cancel "*) echo "$3" >> "$FIX/cancelled" ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
STUB
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" GITHUB_REPOSITORY=o/r FIX="$tmp"

run() { : > "$tmp/cancelled"; : > "$tmp/order"; bash "$script" > "$tmp/out" 2>&1; echo $? > "$tmp/status"; }
q=gh-readonly-queue/main
ref() { printf '{"ref":"refs/heads/%s","object":{"sha":"%s"}}' "$1" "$2"; }
ci() { printf '{"id":%s,"head_branch":"%s","head_sha":"%s","path":"%s"}' "$1" "$2" "$3" "${4:-.github/workflows/ci.yml}"; }

echo "[$(ref "$q/pr-1-a" aaa),$(ref "$q/pr-2-b" bbb)]" > "$tmp/refs.json"
echo "{\"workflow_runs\":[$(ci 11 "$q/pr-1-a" aaa),$(ci 12 "$q/pr-2-b" old),$(ci 13 "$q/pr-3-c" ccc),$(ci 14 "$q/pr-2-b" bbb),$(ci 15 "$q/pr-3-c" ccc .github/workflows/queue-sweep.yml)]}" > "$tmp/runs.json"
GITHUB_SHA=zzz run
expect "exits 0" 0 "$(cat "$tmp/status")"
expect "cancels CI runs whose group is gone or was rebuilt, keeps live ones and other workflows" "12 13" "$(xargs < "$tmp/cancelled")"
expect "reads the runs before the refs" "runs refs" "$(xargs < "$tmp/order")"

GITHUB_SHA=ccc run
expect "never cancels the run for the group that started this sweep" "12" "$(xargs < "$tmp/cancelled")"

touch "$tmp/refs-fail"; GITHUB_SHA=zzz run; rm "$tmp/refs-fail"
expect "a failed ref lookup cancels nothing" "" "$(xargs < "$tmp/cancelled")"
expect "and fails the job" 1 "$(cat "$tmp/status")"

touch "$tmp/runs-fail"; GITHUB_SHA=zzz run; rm "$tmp/runs-fail"
expect "a failed run lookup cancels nothing and fails" "1:" "$(cat "$tmp/status"):$(xargs < "$tmp/cancelled")"

echo '{"workflow_runs":[]}' > "$tmp/runs.json"; GITHUB_SHA=zzz run
expect "nothing in flight: nothing to cancel" "0:" "$(cat "$tmp/status"):$(xargs < "$tmp/cancelled")"

exit $((failures > 0))
