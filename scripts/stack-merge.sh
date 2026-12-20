#!/bin/bash
# stack-merge.sh BASE_HEAD [MAIN]
# Brings a stacked branch up to date after the PR it was stacked on squash-merged into MAIN
# (default origin/main), with a merge commit and no force-push.
#
# A plain `git merge MAIN` uses the old fork point as its merge base, so every line the base PR
# added and your branch then edited conflicts with the squashed copy of the same lines. This
# merges MAIN, then re-merges each conflicted file with the base PR's last head (BASE_HEAD,
# e.g. `gh pr view N --json headRefOid -q .headRefOid`) as the base, which leaves only your own
# edits on top of main. A file that still conflicts is left with markers for you to resolve.
#
# On success it commits the merge and checks that your changes against MAIN are exactly your
# changes against BASE_HEAD. Exit: 0 merged and checked; 1 conflicts left, or the check failed;
# 2 usage or setup, or copies of the base PR's commits it can't match to BASE_HEAD.
set -euo pipefail
base=${1:?usage: stack-merge.sh BASE_HEAD [MAIN]}
main=${2:-origin/main}
git rev-parse -q --verify "$base^{commit}" >/dev/null || { echo "stack-merge: $base is not a commit here (git fetch first?)"; exit 2; }
git rev-parse -q --verify "$main^{commit}" >/dev/null || { echo "stack-merge: $main is not a commit here"; exit 2; }
base=$(git rev-parse "$base^{commit}"); main_sha=$(git rev-parse "$main^{commit}")
# Git names conflicted files from the top of the checkout, so work from there.
cd "$(git rev-parse --show-toplevel)"
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "stack-merge: commit or set aside your changes first"; exit 2; }
# Changed lines only: blob ids and line numbers differ between the two diffs even when the work is the same.
keep="grep -v -e '^index ' -e '^@@'"
changes() { git diff -U0 "$1" "$2" | eval "$keep"; }
compare() { echo "diff <(git diff -U0 $main_sha HEAD | $keep) <(git diff -U0 $base $1 | $keep)"; }
# Git merges text, not code: a hunk that merged cleanly can still call what the other side changed.
build="before you push, build and test the merged tree (npm run test:affected, and scripts/cargo-slot.sh clippy --all-targets for Rust): a hunk that merged with no conflict can still call code that main or the base PR changed"

# Returns 1 for conflicts left to resolve; any other failure stops here with git's own words.
merge() {
  local out
  if out=$(git merge -q --no-edit "$1" 2>&1); then return 0; fi
  if git rev-parse -q --verify MERGE_HEAD >/dev/null && [ -n "$(git diff --name-only --diff-filter=U)" ]; then return 1; fi
  printf '%s\n' "$out"
  echo "stack-merge: merging $1 failed for a reason other than conflicts (above)"
  if git rev-parse -q --verify MERGE_HEAD >/dev/null; then echo "a merge is still in progress: git merge --abort undoes it"; fi
  exit 2
}

# The branch may hold its own copies of the base PR's commits under other SHAs, and merging the real
# head on top of those conflicts in every file they touch. A commit with the very same tree stands
# in for the head, since everything below reads only the files in it. Copies without such a commit
# stop here: taking one that also holds your own work as the base would drop that work.
if ! git merge-base --is-ancestor "$base" HEAD; then
  tree=$(git rev-parse "$base^{tree}")
  copy=$(git log --format='%T %H' HEAD "^$base" "^$main_sha" | awk -v t="$tree" '$1 == t && !c { c = $2 } END { print c }')
  if [ -n "$copy" ]; then
    echo "stack-merge: your branch holds a copy of the base PR's last head $base: using $copy, whose files are all the same"
    base=$copy
  else
    copies=$(git cherry "$base" HEAD "$main_sha" | sed -n 's/^- /  /p')
    if [ -n "$copies" ]; then
      echo "stack-merge: nothing merged. Your branch holds copies of the base PR's commits, oldest first, but no commit with the same files as its last head $base:"
      echo "$copies"
      echo "if the last one holds all of the base PR and none of your own work, run this again with it in place of $base"
      echo "otherwise git merge $base, resolve and commit, then run this again as you did now"
      exit 2
    fi
  fi
fi

# Review fixes pushed to the base PR after you branched come in first, as an ordinary merge.
if ! git merge-base --is-ancestor "$base" HEAD; then
  merge "$base" || { echo "stack-merge: merging the base PR's last head $base conflicted; resolve it, git add and commit, then run this again"; exit 1; }
fi
mine=$(git rev-parse HEAD)

if merge "$main"; then
  echo "stack-merge: $main merged with no conflicts"
else
  left=()
  while IFS= read -r -d '' f; do
    ours=$(mktemp); theirs=$(mktemp); old=$(mktemp)
    if git show ":2:$f" >"$ours" 2>/dev/null && git show ":3:$f" >"$theirs" 2>/dev/null && git show "$base:$f" >"$old" 2>/dev/null; then
      status=0; git merge-file -L mine -L "$base" -L "$main" "$ours" "$old" "$theirs" || status=$?
      if [ "$status" -eq 0 ]; then
        cat "$ours" >"$f"; git add -- "$f"; echo "resolved against the base PR's head: $f"
      elif [ "$status" -le 127 ]; then
        # Markers now show only what clashes against the base PR's head.
        cat "$ours" >"$f"; left+=("$f (markers against the base PR's head)")
      else
        left+=("$f (left as git left it: merge-file can't merge it)")
      fi
    else
      left+=("$f (added or deleted on one side: left as git left it)")
    fi
    rm -f "$ours" "$theirs" "$old"
  done < <(git diff -z --name-only --diff-filter=U)
  if [ ${#left[@]} -gt 0 ]; then
    echo "stack-merge: still conflicted; resolve these by hand, git add them and commit:"
    printf '  %s\n' "${left[@]}"
    echo "then compare with your own changes; only the lines you resolved should differ:"
    echo "  $(compare "$mine")"
    echo "$build"
    exit 1
  fi
  git commit -q --no-edit
fi

# Your work is what you changed on top of the base PR; after the merge, main plus that same work.
if [ "$(changes "$main_sha" HEAD)" = "$(changes "$base" "$mine")" ]; then
  echo "stack-merge: checked, the diff against $main equals the diff against the base PR's head"
  echo "$build"
else
  echo "stack-merge: the diff against $main differs from the diff against the base PR's head; compare:"
  echo "  $(compare "$mine")"
  echo "a line that differs can be one the merge needed, such as a field main's code now requires: read each one"
  echo "$build"
  exit 1
fi
