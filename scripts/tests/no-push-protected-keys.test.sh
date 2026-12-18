#!/usr/bin/env bash
# Tests for scripts/no-push-protected-keys.sh, the Claude Code hook that refuses a commit adding a
# string GitHub push protection refuses. Run: bash scripts/tests/no-push-protected-keys.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."
hook=$PWD/scripts/no-push-protected-keys.sh
tmp=$(mktemp -d "${TMPDIR:-/tmp}/no-push-keys.XXXXXX"); trap 'rm -rf "${tmp:?}"' EXIT
repo=$tmp/repo
git init -q "$repo" && git -C "$repo" config user.email t@example.com && git -C "$repo" config user.name t
printf 'old sk_%s_%s\n' test AAAAAAAAAAAAAAAAAAAAAAAA >"$repo/committed.txt"
git -C "$repo" add committed.txt && git -C "$repo" commit -qm base

failures=0
# verdict COMMAND: "block" or "allow", from the hook's exit status for that Bash call in $repo.
verdict() {
  jq -n --arg c "$1" --arg d "$repo" '{tool_name: "Bash", cwd: $d, tool_input: {command: $c}}' |
    bash "$hook" >/dev/null 2>&1
  case ${PIPESTATUS[1]} in 0) echo allow ;; 2) echo block ;; *) echo "error ${PIPESTATUS[1]}" ;; esac
}
expect() { # expected command (setup runs first in $repo, then is undone)
  local got; got="$(verdict "$2")"
  if [ "$got" = "$1" ]; then echo "ok   $1: $3"; else echo "FAIL $3: expected $1, got $got"; failures=$((failures + 1)); fi
}
stage() { printf '%s\n' "$1" >"$repo/f.txt"; git -C "$repo" add f.txt; }
reset() { git -C "$repo" reset -q; rm -f "$repo/f.txt"; git -C "$repo" checkout -q -- .; }
# Key-shaped strings are built here so this file has none of its own.
sk_test="sk_test_$(printf 'A%.0s' {1..24})" rk_live="rk_live_$(printf 'B%.0s' {1..24})"

stage "const key = \"$sk_test\";"
expect block "git commit -m fixture" "a staged Stripe test secret key"
expect block "git add f.txt && git commit -m x" "after an add in the same command"
expect allow "git status" "a command that isn't a commit"
expect allow "git log --grep commit" "'commit' only as an argument"
reset
stage "key: $rk_live"
expect block "git commit -qm x" "a Stripe restricted key"
reset
stage "const key = \"sk\\u005ftest_AAAAAAAAAAAAAAAAAAAAAAAA\";"
expect allow "git commit -m x" "an escaped prefix passes"
reset
stage 'sk_test_short'
expect allow "git commit -m x" "too short to be a key"
reset
printf 'new %s\n' "$rk_live" >>"$repo/committed.txt"
expect allow "git commit -m x" "an unstaged change isn't committed"
expect block "git commit -am x" "unless -a commits it"
reset
printf 'unrelated\n' >>"$repo/committed.txt"
expect allow "git commit -am x" "a key already committed isn't added again"
reset
got="$(printf 'not json' | bash "$hook" 2>/dev/null; echo $?)"
if [ "$got" = 0 ]; then echo "ok   allow: unreadable input"; else echo "FAIL unreadable input: exit $got"; failures=$((failures + 1)); fi

if [ "$failures" -gt 0 ]; then echo "$failures failure(s)"; exit 1; fi
echo "all passed"
