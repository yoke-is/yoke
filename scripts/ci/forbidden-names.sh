#!/bin/bash
# Fails when any commit in BASE..HEAD adds a forbidden name (scripts/ci/forbidden-names.txt) in its
# message, in a path it touches, or in a line it adds, binary files included. A pull request's
# branch is public as soon as it's pushed, and commits from before a history rewrite can come back
# through it, for example by merging an old main into the branch. src/fictionalNames.test.ts only
# reads the tip's text files.
#   bash scripts/ci/forbidden-names.sh BASE HEAD
# Its output names the commit and where the name is, never the name itself: CI logs are public.
set -uo pipefail
[ $# -eq 2 ] || { echo "usage: forbidden-names.sh BASE HEAD" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
range="$1..$2"
git rev-list "$range" >/dev/null 2>&1 || { echo "forbidden-names: can't read the commits $range" >&2; exit 2; }
names=()
while IFS= read -r line; do
  case "$line" in '#'*|'') continue ;; esac
  names+=("${line// /}")
done <"$here/forbidden-names.txt"
[ ${#names[@]} -gt 0 ] || { echo "forbidden-names: the list is empty" >&2; exit 2; }
found=0
for i in "${!names[@]}"; do
  w=${names[$i]}; n=$((i + 1))
  for c in $(git rev-list "$range"); do
    where=()
    git log -1 --format=%B "$c" | grep -qiF -- "$w" && where+=(message)
    git diff-tree --no-commit-id -r -m --root --name-only "$c" | grep -qiF -- "$w" && where+=(path)
    git diff-tree --no-commit-id -r -m --root -p --text --no-ext-diff --no-textconv -U0 "$c" \
      | grep -a '^+' | grep -av '^+++ ' | grep -aqiF -- "$w" && where+=(content)
    if [ ${#where[@]} -gt 0 ]; then
      echo "commit ${c:0:12} adds forbidden name #$n in its ${where[*]}"
      found=1
    fi
  done
done
if [ $found -eq 1 ]; then
  echo "Remove it from these commits (rebase the branch onto main and drop or rewrite them), then push again."
  exit 1
fi
echo "ok: no forbidden name in $(git rev-list --count "$range") commit(s)"
