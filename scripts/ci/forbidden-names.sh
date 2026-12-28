#!/bin/bash
# Fails when any commit in BASE..HEAD adds a forbidden name (scripts/ci/forbidden-names.txt) in its
# message, in a path it touches, or in a line it adds, binary files included. A pull request's
# branch is public as soon as it's pushed, and commits from before a history rewrite can come back
# through it, for example by merging an old main into the branch. src/fictionalNames.test.ts only
# reads the tip's text files.
#   bash scripts/ci/forbidden-names.sh BASE HEAD
# Both commits need their whole history: in a shallow clone it exits 2 rather than check a cut range.
# Its output names the commit and where a name is, never the name itself: CI logs are public.
set -u
[ $# -eq 2 ] || { echo "usage: forbidden-names.sh BASE HEAD" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
git merge-base "$1" "$2" >/dev/null 2>&1 \
  || { echo "forbidden-names: no common history for $1 and $2: fetch both in full" >&2; exit 2; }
commits=$(git rev-list "$1..$2") || { echo "forbidden-names: can't list $1..$2" >&2; exit 2; }
# A common ancestor can show through a merge's second parent while the first-parent line is still
# cut, so a shallow boundary inside the range also means a cut range.
shallow=$(git rev-parse --git-path shallow)
if [ -s "$shallow" ]; then
  cut=$(grep -xF -f "$shallow" <<<"$commits")
  [ -z "$cut" ] || { echo "forbidden-names: history is cut at ${cut:0:12} inside $1..$2: fetch both in full" >&2; exit 2; }
fi
patterns=$(mktemp); trap 'rm -f "$patterns"' EXIT
# Each name is one token written in pieces: strip CR, skip comments, then join the pieces.
tr -d '\r' <"$here/forbidden-names.txt" | grep -v '^[[:space:]]*#' | tr -d '[:blank:]' | grep . >"$patterns"
[ -s "$patterns" ] || { echo "forbidden-names: the list is empty" >&2; exit 2; }
# grep without -q reads all its input, so the command feeding it never dies of a closed pipe.
has() { grep -aiF -f "$patterns" >/dev/null; }
found=0
for c in $commits; do
  where=()
  git log -1 --format=%B "$c" | has && where+=(message)
  git log -1 --format='%an%n%ae%n%cn%n%ce' "$c" | has && where+=(author)
  git -c core.quotePath=false diff-tree --no-commit-id -r -m --root --name-only "$c" | has && where+=(path)
  # Every added line, file headers included: a path hit shows here too, which is harmless.
  git -c core.quotePath=false diff-tree --no-commit-id -r -m --root -p --text --no-ext-diff --no-textconv -U0 "$c" \
    | grep -a '^+' | has && where+=(content)
  if [ ${#where[@]} -gt 0 ]; then
    echo "commit ${c:0:12} adds a forbidden name in its ${where[*]}"
    found=1
  fi
done
if [ $found -eq 1 ]; then
  echo "Remove it from these commits (rebase onto main and drop or rewrite them), then push again."
  echo "A merge commit is checked against each parent, so merging in a branch that still holds a name flags the merge too."
  exit 1
fi
echo "ok: no forbidden name in $(printf '%s' "$commits" | grep -c .) commit(s)"
