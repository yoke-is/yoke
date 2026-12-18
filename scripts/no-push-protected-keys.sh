#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse a `git commit` that adds a line
# GitHub push protection will refuse at push time, such as a made-up Stripe key in a test
# fixture. Found only at push, it costs a re-commit on a new branch (history isn't rewritten
# here) and a new review. Write such a fixture with a character escaped (sk\u005ftest_) or build
# it in the test. The list holds only patterns push protection has refused in this repo: other
# key-shaped fixtures (sk-ant-, AKIA, xoxb-) push fine, so they aren't refused here.
# It checks the hook's folder, or git -C DIR's; a `cd DIR &&` before the commit isn't followed.
set -uo pipefail
command -v jq >/dev/null || { echo "no-push-protected-keys: jq not found, so commits are not checked" >&2; exit 0; }
input=$(cat)
cmd=$(jq -r '.tool_input.command // empty' <<<"$input" 2>/dev/null) || exit 0
dir=$(jq -r '.cwd // empty' <<<"$input" 2>/dev/null) || exit 0
[ -n "$dir" ] || dir=$PWD

# Stripe secret and restricted keys, live and test.
pattern='[sr]k_(live|test)_[0-9A-Za-z]{24,}'

# A command that runs `git commit` (after ; & | or at the start, with git's own -c/-C options).
commit='(^|[;&|(] *)git( +-[cC] +[^ ]+)* +commit([ ;&|)]|$)'
grep -Eq -- "$commit" <<<"$cmd" || exit 0
# git -C DIR commits in DIR.
c=$(grep -Eo -- 'git +-C +[^ ;&|]+' <<<"$cmd" | head -1 | sed -E 's/^git +-C +//; s/^["'\'']//; s/["'\'']$//')
case $c in '') ;; /*) dir=$c ;; *) dir=$dir/$c ;; esac

# This runs before the command does, so a `git add` in it hasn't staged anything yet, and -a,
# -i or a pathspec commit unstaged changes. Check what is staged, unstaged and untracked.
added() { git -C "$dir" diff --no-color -U0 "$@" 2>/dev/null | grep -E '^\+' | grep -Ev '^\+\+\+ '; }
top=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) || exit 0
untracked() { (cd "$top" && git ls-files -z -o --exclude-standard | xargs -0 grep -IhE -- "$pattern" 2>/dev/null); }
hits=$( { added --cached; added; untracked; } | grep -Eo -- "$pattern" | sort -u)
[ -n "$hits" ] || exit 0
# The changed or untracked files that hold one, to say where it is.
files=$(cd "$top" && { git diff --name-only --cached; git diff --name-only; git ls-files -o --exclude-standard; } |
  sort -u | while IFS= read -r f; do [ -f "$f" ] && grep -qIE -- "$pattern" "$f" && printf '%s\n' "$f"; done)
{
  echo "Refused: this commit, or a change waiting in the checkout, adds a string GitHub push"
  echo "protection refuses at push time:"
  printf '  %s\n' $hits | sed -E 's/(_[A-Za-z0-9]{4})[A-Za-z0-9]+$/\1…/'
  [ -z "$files" ] || { echo "in:"; printf '  %s\n' $files; }
  echo "If it's a made-up test value, escape a character (sk\\u005ftest_ in JSON or a string literal)"
  echo "or build it in the test. If it's a real key, take it out: it must not be committed at all."
} >&2
exit 2
