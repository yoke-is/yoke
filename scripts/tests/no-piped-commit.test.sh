#!/usr/bin/env bash
# Tests for scripts/no-piped-commit.sh, the Claude Code hook that refuses a commit or push chained
# with && onto a pipeline, whose status is its last command's (tail, grep) and not the check's.
# Run: bash scripts/tests/no-piped-commit.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

failures=0
verdict() {
  jq -n --arg c "$1" '{tool_name: "Bash", tool_input: {command: $c}}' 2>/dev/null |
    bash scripts/no-piped-commit.sh >/dev/null 2>&1
  local status=${PIPESTATUS[1]}
  case $status in 0) echo allow ;; 2) echo block ;; *) echo "error $status" ;; esac
}
expect() {
  local got; got="$(verdict "$2")"
  if [ "$got" = "$1" ]; then echo "ok   $1: $2"; else echo "FAIL $2: expected $1, got $got"; failures=$((failures + 1)); fi
}

# The three ways it went wrong: tail, grep and a grep | tail each hid a failing check.
expect block "cargo-slot.sh clippy --all-targets -- -D warnings 2>&1 | tail -3 && git add -A && git commit -qm fix"
expect block "npx vitest run src/a.test.ts 2>&1 | grep 'Tests ' && git commit -qam fix"
expect block "npm run test:affected 2>&1 | grep -E 'passed|failed' | tail -5 && git commit -qm x"
expect block "npm test | tail -2 && git push -u origin topic"
expect block "(cd src-tauri && cargo test 2>&1 | tail -3) && git -C . commit -qm x"
expect block "npm test |& tail -2 && git commit -qm x"
# The check's own status gates the commit.
expect allow "set -o pipefail; npm test | tail -2 && git commit -qm x"
expect allow "npm test | tail -2; [ \${PIPESTATUS[0]} = 0 ] && git commit -qm x"
expect allow "npm test && git commit -qm x"
expect allow "npm test 2>&1 | tail -3"
expect allow "npm test | tail -3; git status"
expect allow "git log --oneline | head -3 && echo done"
expect allow "npm test || git commit -qm wip"
# A | inside quotes or a heredoc's text is no pipe.
expect allow "grep -E 'a|b' notes.txt && git commit -qm x"
expect allow "git commit -qm \"fix a | b\" && git push"
expect allow "printf 'a\\n' && git commit -q -F - <<'MSG'
Note: x | y && git push is what we avoid
MSG
git push"
expect allow "git add -A && git commit -q -F - <<MSG
a | b && git push
MSG"
# One per line or ; keeps the check and the commit apart only when the commit has no && to the pipe.
expect allow "npm test | tail -3
git commit -qm x"
expect block "npm test | tail -3; npm run build | tail -1 && git commit -qm x"
expect allow "npm test | tail -2 && echo ok; git commit -qm x"

# Lines a shell joins: a trailing && or |, or a backslash.
expect block "npm test | tail -3 &&
  git commit -qm x"
expect block "npm test | tail -3 \\
  && git commit -qm x"
expect block "npm test |
  tail -3 && git commit -qm x"
expect allow "npm test &&
  git commit -qm x"
# A quoted message over several lines, and a here-string, hide nothing and add nothing.
expect allow "git commit -qm \"first line
a | b\" && git push"
expect block "cat <<<\"x\"
npm test | tail -3 && git commit -qm x"
# Saying pipefail in a message doesn't set it; git's verb is its first word, not stash push.
expect block "npm test | tail && git commit -m \"handle pipefail\""
expect allow "set -eo pipefail; npm test | tail && git commit -qm x"
expect allow "git diff | head && git stash push -m wip"
expect block "npm test | tail -1 && git -C src-tauri -c user.name=x commit -qm y"

# An apostrophe in a comment or a double-quoted message is no quote; blank and comment lines
# don't end a list that a trailing && carries on.
expect block "# don't forget
npm test | tail -3 && git commit -m \"can't\""
expect block "npm test | tail -3 &&

  # then
  git commit -qm x"
expect allow "git commit -m \"it's # not a comment | x\" && git push"

expect allow "git commit -m \"one \\
two | x\" && git push"
expect allow "git commit -m \"say \\\"a | b\\\"\" && git push"
expect block "echo a;# don't
npm test | tail -3 && git commit -m \"can't\""

if [ "$failures" -gt 0 ]; then echo "$failures failure(s)"; exit 1; fi
echo "all passed"
