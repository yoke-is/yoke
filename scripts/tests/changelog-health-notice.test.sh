#!/usr/bin/env bash
# Tests for scripts/ci/changelog-health-notice.sh, which keeps one open issue while Changelog
# health is red and closes it once it passes again. `gh` is a stub that serves the open issues
# from a fixture through the script's own --jq filter (with jq) and logs what it writes.
# Run: bash scripts/tests/changelog-health-notice.test.sh
set -uo pipefail
script="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ci/changelog-health-notice.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

failures=0
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failures=$((failures + 1)); fi
}

mkdir -p "$tmp/bin"
cat > "$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
jqf=""; i=1; for a in "$@"; do [ "$prev" = --jq ] && jqf=$a; prev=$a; done
case "$1 $2" in
  "issue list") [ -e "$FIX/list-fail" ] && exit 1; jq -r "$jqf" "$FIX/open.json" ;;
  "issue create"|"issue comment"|"issue close") [ -e "$FIX/write-fail" ] && exit 1; echo "$2 $3" >> "$FIX/writes"; printf '%s\n' "$*" >> "$FIX/args" ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
STUB
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" FIX="$tmp" RUN_URL=https://example.test/run/1

title="Changelog health: yoke.is/changelog has stopped updating"
run() { : > "$tmp/writes"; : > "$tmp/args"; bash "$script" "$1" > "$tmp/out" 2>&1; echo $? > "$tmp/status"; }
writes() { tr '\n' ';' < "$tmp/writes"; }

echo '[]' > "$tmp/open.json"
run red
expect "red with no issue open: opens one" "0:create --title;" "$(cat "$tmp/status"):$(writes)"
expect "the new issue names the failed run" 1 "$(grep -c "$RUN_URL" "$tmp/args")"
expect "and has the title the next run looks for" 1 "$(grep -cF -- "--title $title" "$tmp/args")"

echo "[{\"number\":7,\"title\":\"$title\"},{\"number\":9,\"title\":\"Something else\"}]" > "$tmp/open.json"
run red
expect "red with the issue open: comments on it, opens no second one" "0:comment 7;" "$(cat "$tmp/status"):$(writes)"

run green
expect "green with the issue open: closes it" "0:close 7;" "$(cat "$tmp/status"):$(writes)"

echo '[{"number":9,"title":"Something else"}]' > "$tmp/open.json"
run green
expect "green with no issue open: writes nothing" "0:" "$(cat "$tmp/status"):$(writes)"

touch "$tmp/list-fail"; run red; rm "$tmp/list-fail"
expect "a failed issue lookup writes nothing and fails" "1:" "$(cat "$tmp/status"):$(writes)"

echo '[]' > "$tmp/open.json"; touch "$tmp/write-fail"; run red; rm "$tmp/write-fail"
expect "a failed write fails the step" 1 "$(cat "$tmp/status")"

run blue
expect "anything but red or green is refused" "2:" "$(cat "$tmp/status"):$(writes)"

exit $((failures > 0))
