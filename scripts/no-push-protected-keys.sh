#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse a `git commit` that adds a line
# GitHub push protection will refuse at push time, such as a made-up Stripe key in a test
# fixture. Found only at push, it costs a re-commit on a new branch (history isn't rewritten
# here) and a new review. Write such a fixture with a character escaped (sk\u005ftest_) or build
# it in the test. The list holds only patterns push protection has refused in this repo: other
# key-shaped fixtures (sk-ant-, AKIA, xoxb-) push fine, so they aren't refused here.
set -uo pipefail
command -v jq >/dev/null || { echo "no-push-protected-keys: jq not found, so commits are not checked" >&2; exit 0; }
input=$(cat)
cmd=$(jq -r '.tool_input.command // empty' <<<"$input" 2>/dev/null) || exit 0
dir=$(jq -r '.cwd // empty' <<<"$input" 2>/dev/null) || exit 0
[ -n "$dir" ] || dir=$PWD

# Stripe secret and restricted keys, live and test.
pattern='[sr]k_(live|test)_[0-9A-Za-z]{24,}'

# A command that runs `git commit` (after ; & | or at the start, with git's own -c/-C options).
commit='(^|[;&|(] *)git( +-[cC] +[^ ]+)* +commit( |$)'
grep -Eq -- "$commit" <<<"$cmd" || exit 0
all=
grep -Eq -- "$commit(.* )?(-[a-zA-Z]*a[a-zA-Z]*|--all)( |$)" <<<"$cmd" && all=1

added() { git -C "$dir" diff --no-color -U0 "$@" 2>/dev/null | grep -E '^\+[^+]|^\+$'; }
hits=$( { added --cached; [ -z "$all" ] || added; } | grep -Eo -- "$pattern" | sort -u)
[ -n "$hits" ] || exit 0
{
  echo "Refused: this commit adds a string GitHub push protection refuses at push time:"
  printf '  %s\n' $hits | sed -E 's/(_[A-Za-z0-9]{4})[A-Za-z0-9]+$/\1…/'
  echo "If it's a made-up test value, escape a character (sk\\u005ftest_ in JSON or a string literal)"
  echo "or build it in the test. If it's a real key, take it out: it must not be committed at all."
} >&2
exit 2
