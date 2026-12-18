#!/usr/bin/env bash
# Tests for scripts/no-push-protected-keys.sh, the Claude Code hook that refuses a commit adding a
# string GitHub push protection refuses. Run: bash scripts/tests/no-push-protected-keys.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."
hook=$PWD/scripts/no-push-protected-keys.sh
tmp=$(mktemp -d "${TMPDIR:-/tmp}/no-push-keys.XXXXXX"); trap 'rm -rf "${tmp:?}"' EXIT
repo=$tmp/repo
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q "$repo" && git -C "$repo" config user.email t@example.com && git -C "$repo" config user.name t
printf 'old sk_%s_%s\n' test AAAAAAAAAAAAAAAAAAAAAAAA >"$repo/committed.txt"
git -C "$repo" add committed.txt && git -C "$repo" commit -qm base || { echo "FAIL setup: base commit"; exit 1; }

failures=0
# verdict COMMAND: "block" or "allow", from the hook's exit status for that Bash call in $repo.
verdict() {
  jq -n --arg c "$1" --arg d "${CWD:-$repo}" '{tool_name: "Bash", cwd: $d, tool_input: {command: $c}}' |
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
expect allow "git status" "a command that isn't a commit"
expect allow "git log --grep commit" "'commit' only as an argument"
reset
stage "key: $rk_live"
expect block "git commit -qm x" "a Stripe restricted key"
reset
stage "const key = \"sk\\u005ftest_AAAAAAAAAAAAAAAAAAAAAAAA\";"
expect allow "git commit -m x" "an escaped prefix passes"
reset
printf 'k = "%s"\n' "$sk_test" >"$repo/new.txt"
expect block "git add new.txt && git commit -m x" "an untracked file the same command adds"
CWD=$tmp expect block "git -C $repo commit -m x" "git -C names the repo, from another folder"
CWD=$tmp expect allow "git commit -m x" "without -C, another folder isn't this repo"
mkdir -p "$repo/sub"
CWD=$repo/sub expect block "git add ../new.txt && git commit -m x" "from a subfolder, an untracked file above it"
msg=$(jq -n --arg d "$repo" '{cwd: $d, tool_input: {command: "git commit -m x"}}' | bash "$hook" 2>&1)
if grep -q '^  new.txt$' <<<"$msg"; then echo "ok   names the file that holds the key"; else echo "FAIL names the file: $msg"; failures=$((failures + 1)); fi
printf '%s\n' "$rk_live" >"$repo/two words.txt"
msg=$(jq -n --arg d "$repo" '{cwd: $d, tool_input: {command: "git commit -m x"}}' | bash "$hook" 2>&1)
if grep -q '^  two words.txt$' <<<"$msg" && grep -q '^  new.txt$' <<<"$msg"; then echo "ok   names each file, one with a space"; else echo "FAIL names files with spaces: $msg"; failures=$((failures + 1)); fi
rm -f "$repo/new.txt" "$repo/two words.txt"
printf '+%s\n' "$rk_live" >"$repo/plus.txt"; git -C "$repo" add plus.txt
expect block "git commit -m x" "a key on a line that starts with +"
reset; rm -f "$repo/plus.txt"
printf '%s\n' "$sk_test" >"$repo/.gitignore-me"; printf '.gitignore-me\n.gitignore\n' >"$repo/.gitignore"
expect allow "git commit -m x" "an ignored file isn't checked"
rm -f "$repo/.gitignore-me" "$repo/.gitignore"
stage 'sk_test_short'
expect allow "git commit -m x" "too short to be a key"
reset
printf 'new %s\n' "$rk_live" >>"$repo/committed.txt"
expect block "git commit -am x" "an unstaged change -a commits"
expect block "git commit -m x" "an unstaged change is refused before it is committed later"
reset
printf 'unrelated\n' >>"$repo/committed.txt"
expect allow "git commit -am x" "a key already committed isn't added again"
reset
got="$(printf 'not json' | bash "$hook" 2>/dev/null; echo $?)"
if [ "$got" = 0 ]; then echo "ok   allow: unreadable input"; else echo "FAIL unreadable input: exit $got"; failures=$((failures + 1)); fi

if [ "$failures" -gt 0 ]; then echo "$failures failure(s)"; exit 1; fi
echo "all passed"
